//! AgentVault — on-chain spending guardrails for AI agents.
//!
//! An owner (a human) funds a vault and hands an AI agent a key that can only
//! spend from it under rules enforced by this program:
//!   * per-transaction limit   — the most the agent may pay on its own at once
//!   * daily limit             — the most the agent may pay on its own per UTC day
//!   * allowlist               — the only wallets the agent may pay on its own
//!   * pause switch            — the owner can freeze the agent instantly
//!
//! An owner may add a policy with extra rules (`set_policy`):
//!   * payments per day        — stops an agent stuck in a loop of small payments
//!   * active hours (UTC)      — no autonomous spending outside working hours
//!   * per-recipient daily cap — e.g. at most 3 USDC a day to one cloud provider
//!
//! Anything outside those rules cannot be paid directly. The agent may instead
//! open an approval request: the funds move into an escrow account owned by the
//! request, and only the owner can release them to the recipient (approve) or
//! send them back to the vault (reject).

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("Dnm5tQcPXbMAWD6x7gPn2SYhURm9F3CYZKCX3fb6Hv4C");

pub const VAULT_SEED: &[u8] = b"vault";
pub const PENDING_SEED: &[u8] = b"pending";
pub const POLICY_SEED: &[u8] = b"policy";
pub const MAX_ALLOWLIST: usize = 10;
pub const MAX_PENDING: u8 = 5;
pub const MAX_MEMO_LEN: usize = 64;
pub const MAX_RECIPIENT_CAPS: usize = 10;
const SECONDS_PER_DAY: i64 = 86_400;
const SECONDS_PER_HOUR: i64 = 3_600;

#[program]
pub mod agent_vault {
    use super::*;

    // ───────────────────────── owner: setup ─────────────────────────

    pub fn initialize_vault(
        ctx: Context<InitializeVault>,
        daily_limit: u64,
        per_tx_limit: u64,
    ) -> Result<()> {
        require!(per_tx_limit <= daily_limit, VaultError::InvalidLimits);
        require_keys_neq!(
            ctx.accounts.owner.key(),
            ctx.accounts.agent.key(),
            VaultError::AgentIsOwner
        );

        let vault = &mut ctx.accounts.vault;
        vault.owner = ctx.accounts.owner.key();
        vault.agent = ctx.accounts.agent.key();
        vault.mint = ctx.accounts.mint.key();
        vault.daily_limit = daily_limit;
        vault.per_tx_limit = per_tx_limit;
        vault.spent_today = 0;
        vault.current_day = Clock::get()?.unix_timestamp / SECONDS_PER_DAY;
        vault.paused = false;
        vault.pending_count = 0;
        vault.next_request_id = 0;
        vault.total_spent = 0;
        vault.bump = ctx.bumps.vault;
        vault.allowlist = Vec::new();

        emit!(VaultCreated {
            vault: vault.key(),
            owner: vault.owner,
            agent: vault.agent,
            mint: vault.mint,
            daily_limit,
            per_tx_limit,
        });
        Ok(())
    }

    /// Anyone may top up a vault.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.depositor_token_account.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault_token_account.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        emit!(Deposited {
            vault: ctx.accounts.vault.key(),
            from: ctx.accounts.depositor.key(),
            amount,
        });
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let vault = &ctx.accounts.vault;
        let seeds: &[&[u8]] = &[
            VAULT_SEED,
            vault.owner.as_ref(),
            vault.agent.as_ref(),
            &[vault.bump],
        ];
        transfer_signed(
            &ctx.accounts.token_program,
            &ctx.accounts.mint,
            ctx.accounts.vault_token_account.to_account_info(),
            ctx.accounts.owner_token_account.to_account_info(),
            ctx.accounts.vault.to_account_info(),
            &[seeds],
            amount,
        )?;
        emit!(Withdrawn {
            vault: ctx.accounts.vault.key(),
            amount,
        });
        Ok(())
    }

    pub fn update_limits(
        ctx: Context<OwnerOnly>,
        daily_limit: u64,
        per_tx_limit: u64,
    ) -> Result<()> {
        require!(per_tx_limit <= daily_limit, VaultError::InvalidLimits);
        let vault = &mut ctx.accounts.vault;
        vault.daily_limit = daily_limit;
        vault.per_tx_limit = per_tx_limit;
        emit!(LimitsUpdated {
            vault: vault.key(),
            daily_limit,
            per_tx_limit,
        });
        Ok(())
    }

    pub fn add_to_allowlist(ctx: Context<OwnerOnly>, recipient: Pubkey) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        require!(
            !vault.allowlist.contains(&recipient),
            VaultError::AlreadyAllowed
        );
        require!(
            vault.allowlist.len() < MAX_ALLOWLIST,
            VaultError::AllowlistFull
        );
        vault.allowlist.push(recipient);
        emit!(AllowlistChanged {
            vault: vault.key(),
            recipient,
            added: true,
        });
        Ok(())
    }

    pub fn remove_from_allowlist(ctx: Context<OwnerOnly>, recipient: Pubkey) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let before = vault.allowlist.len();
        vault.allowlist.retain(|k| k != &recipient);
        require!(vault.allowlist.len() < before, VaultError::NotInAllowlist);
        emit!(AllowlistChanged {
            vault: vault.key(),
            recipient,
            added: false,
        });
        Ok(())
    }

    /// Kill switch. While paused the agent can neither pay nor request approvals.
    pub fn set_paused(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.paused = paused;
        emit!(PauseChanged {
            vault: vault.key(),
            paused,
        });
        Ok(())
    }

    /// Extra rules for autonomous payments, kept in their own account so vaults
    /// created without them keep working unchanged:
    ///   * `max_payments_per_day` — 0 means no limit
    ///   * `active_from_hour`..`active_to_hour` — UTC hours in which the agent
    ///     may pay on its own; equal values mean any time, from > to wraps midnight
    ///   * `recipient_caps` — a daily ceiling per recipient
    /// Calling it again replaces the rules; today's counters are kept.
    pub fn set_policy(
        ctx: Context<SetPolicy>,
        max_payments_per_day: u16,
        active_from_hour: u8,
        active_to_hour: u8,
        recipient_caps: Vec<RecipientCapInput>,
    ) -> Result<()> {
        require!(
            active_from_hour < 24 && active_to_hour < 24,
            VaultError::InvalidPolicy
        );
        require!(
            recipient_caps.len() <= MAX_RECIPIENT_CAPS,
            VaultError::InvalidPolicy
        );
        for (i, cap) in recipient_caps.iter().enumerate() {
            require!(cap.daily_cap > 0, VaultError::InvalidPolicy);
            require!(
                !recipient_caps[..i]
                    .iter()
                    .any(|c| c.recipient == cap.recipient),
                VaultError::InvalidPolicy
            );
        }

        let now = Clock::get()?.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let policy = &mut ctx.accounts.policy;
        if policy.vault == Pubkey::default() {
            policy.vault = vault_key;
            policy.bump = ctx.bumps.policy;
            policy.current_day = now / SECONDS_PER_DAY;
        }
        policy.roll_day(now);

        // What was already paid today to a recipient that stays capped still counts.
        let previous = std::mem::take(&mut policy.recipient_caps);
        policy.recipient_caps = recipient_caps
            .iter()
            .map(|c| RecipientCap {
                recipient: c.recipient,
                daily_cap: c.daily_cap,
                spent_today: previous
                    .iter()
                    .find(|p| p.recipient == c.recipient)
                    .map_or(0, |p| p.spent_today),
            })
            .collect();
        policy.max_payments_per_day = max_payments_per_day;
        policy.active_from_hour = active_from_hour;
        policy.active_to_hour = active_to_hour;

        emit!(PolicyUpdated {
            vault: vault_key,
            max_payments_per_day,
            active_from_hour,
            active_to_hour,
            recipient_caps,
        });
        Ok(())
    }

    // ───────────────────────── agent ─────────────────────────

    /// Autonomous payment. Succeeds only if every rule passes.
    pub fn pay(ctx: Context<Pay>, amount: u64, memo: String) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        require!(memo.len() <= MAX_MEMO_LEN, VaultError::MemoTooLong);

        let recipient = ctx.accounts.recipient_token_account.owner;
        let now = Clock::get()?.unix_timestamp;

        let (owner, agent, bump, spent_today) = {
            let vault = &mut ctx.accounts.vault;
            require!(!vault.paused, VaultError::VaultPaused);
            require!(
                vault.allowlist.contains(&recipient),
                VaultError::RecipientNotAllowed
            );
            require!(amount <= vault.per_tx_limit, VaultError::ExceedsPerTxLimit);

            vault.roll_day(now);
            let new_spent = vault
                .spent_today
                .checked_add(amount)
                .ok_or(VaultError::MathOverflow)?;
            require!(new_spent <= vault.daily_limit, VaultError::ExceedsDailyLimit);

            vault.spent_today = new_spent;
            vault.total_spent = vault
                .total_spent
                .checked_add(amount)
                .ok_or(VaultError::MathOverflow)?;
            (vault.owner, vault.agent, vault.bump, vault.spent_today)
        };

        enforce_policy(&ctx.accounts.policy.to_account_info(), recipient, amount, now)?;

        let seeds: &[&[u8]] = &[VAULT_SEED, owner.as_ref(), agent.as_ref(), &[bump]];
        transfer_signed(
            &ctx.accounts.token_program,
            &ctx.accounts.mint,
            ctx.accounts.vault_token_account.to_account_info(),
            ctx.accounts.recipient_token_account.to_account_info(),
            ctx.accounts.vault.to_account_info(),
            &[seeds],
            amount,
        )?;

        emit!(PaymentMade {
            vault: ctx.accounts.vault.key(),
            recipient,
            amount,
            spent_today,
            memo,
        });
        Ok(())
    }

    /// For payments the agent may not make on its own (over the limit or to an
    /// unknown recipient): lock the funds in escrow and wait for the owner.
    pub fn request_approval(ctx: Context<RequestApproval>, amount: u64, memo: String) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        require!(memo.len() <= MAX_MEMO_LEN, VaultError::MemoTooLong);

        let (owner, agent, bump, id) = {
            let vault = &mut ctx.accounts.vault;
            require!(!vault.paused, VaultError::VaultPaused);
            require!(vault.pending_count < MAX_PENDING, VaultError::TooManyPending);
            let id = vault.next_request_id;
            vault.next_request_id = id.checked_add(1).ok_or(VaultError::MathOverflow)?;
            vault.pending_count += 1;
            (vault.owner, vault.agent, vault.bump, id)
        };

        let pending = &mut ctx.accounts.pending;
        pending.vault = ctx.accounts.vault.key();
        pending.id = id;
        pending.recipient_token_account = ctx.accounts.recipient_token_account.key();
        pending.recipient = ctx.accounts.recipient_token_account.owner;
        pending.amount = amount;
        pending.rent_payer = ctx.accounts.agent.key();
        pending.created_at = Clock::get()?.unix_timestamp;
        pending.bump = ctx.bumps.pending;
        pending.memo = memo.clone();

        let seeds: &[&[u8]] = &[VAULT_SEED, owner.as_ref(), agent.as_ref(), &[bump]];
        transfer_signed(
            &ctx.accounts.token_program,
            &ctx.accounts.mint,
            ctx.accounts.vault_token_account.to_account_info(),
            ctx.accounts.escrow_token_account.to_account_info(),
            ctx.accounts.vault.to_account_info(),
            &[seeds],
            amount,
        )?;

        emit!(ApprovalRequested {
            vault: ctx.accounts.vault.key(),
            id,
            recipient: ctx.accounts.recipient_token_account.owner,
            amount,
            memo,
        });
        Ok(())
    }

    // ───────────────────────── owner: approvals ─────────────────────────

    pub fn approve_payment(ctx: Context<ApprovePayment>) -> Result<()> {
        let a = &ctx.accounts;
        let (amount, id) = (a.pending.amount, a.pending.id);
        release_escrow(
            &a.token_program,
            &a.mint,
            &a.pending,
            a.escrow_token_account.to_account_info(),
            a.recipient_token_account.to_account_info(),
            a.rent_payer.to_account_info(),
        )?;

        let vault = &mut ctx.accounts.vault;
        vault.pending_count = vault.pending_count.saturating_sub(1);
        vault.total_spent = vault
            .total_spent
            .checked_add(amount)
            .ok_or(VaultError::MathOverflow)?;

        emit!(ApprovalResolved {
            vault: vault.key(),
            id,
            approved: true,
        });
        Ok(())
    }

    pub fn reject_payment(ctx: Context<RejectPayment>) -> Result<()> {
        let a = &ctx.accounts;
        let id = a.pending.id;
        release_escrow(
            &a.token_program,
            &a.mint,
            &a.pending,
            a.escrow_token_account.to_account_info(),
            a.vault_token_account.to_account_info(),
            a.rent_payer.to_account_info(),
        )?;

        let vault = &mut ctx.accounts.vault;
        vault.pending_count = vault.pending_count.saturating_sub(1);

        emit!(ApprovalResolved {
            vault: vault.key(),
            id,
            approved: false,
        });
        Ok(())
    }
}

// ───────────────────────── helpers ─────────────────────────

/// Applies the owner's extra rules (see `set_policy`) to an autonomous payment
/// and counts it. The account's address is fixed by its seeds, so an agent
/// cannot leave it out; a vault without a policy passes an empty account.
fn enforce_policy(
    policy_info: &AccountInfo,
    recipient: Pubkey,
    amount: u64,
    now: i64,
) -> Result<()> {
    if policy_info.owner != &crate::ID || policy_info.data_is_empty() {
        return Ok(());
    }
    let mut data = policy_info.try_borrow_mut_data()?;
    let mut policy = Policy::try_deserialize(&mut &data[..])?;

    let hour = (now.rem_euclid(SECONDS_PER_DAY) / SECONDS_PER_HOUR) as u8;
    require!(policy.allows_hour(hour), VaultError::OutsideActiveHours);

    policy.roll_day(now);
    require!(
        policy.max_payments_per_day == 0 || policy.payments_today < policy.max_payments_per_day,
        VaultError::TooManyPaymentsToday
    );
    policy.payments_today = policy.payments_today.saturating_add(1);

    if let Some(cap) = policy
        .recipient_caps
        .iter_mut()
        .find(|c| c.recipient == recipient)
    {
        let spent = cap
            .spent_today
            .checked_add(amount)
            .ok_or(VaultError::MathOverflow)?;
        require!(spent <= cap.daily_cap, VaultError::ExceedsRecipientCap);
        cap.spent_today = spent;
    }

    let mut out: &mut [u8] = &mut data[..];
    policy.try_serialize(&mut out)
}

fn transfer_signed<'info>(
    token_program: &Interface<'info, TokenInterface>,
    mint: &InterfaceAccount<'info, Mint>,
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    signer_seeds: &[&[&[u8]]],
    amount: u64,
) -> Result<()> {
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from,
                mint: mint.to_account_info(),
                to,
                authority,
            },
            signer_seeds,
        ),
        amount,
        mint.decimals,
    )
}

/// Moves all escrowed funds to `destination`, then closes the escrow token
/// account (its rent goes back to whoever paid it).
fn release_escrow<'info>(
    token_program: &Interface<'info, TokenInterface>,
    mint: &InterfaceAccount<'info, Mint>,
    pending: &Account<'info, PendingPayment>,
    escrow: AccountInfo<'info>,
    destination: AccountInfo<'info>,
    rent_payer: AccountInfo<'info>,
) -> Result<()> {
    let id_bytes = pending.id.to_le_bytes();
    let bump = [pending.bump];
    let seeds: &[&[u8]] = &[PENDING_SEED, pending.vault.as_ref(), &id_bytes, &bump];

    transfer_signed(
        token_program,
        mint,
        escrow.clone(),
        destination,
        pending.to_account_info(),
        &[seeds],
        pending.amount,
    )?;

    token_interface::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: escrow,
            destination: rent_payer,
            authority: pending.to_account_info(),
        },
        &[seeds],
    ))
}

// ───────────────────────── state ─────────────────────────

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub mint: Pubkey,
    pub daily_limit: u64,
    pub per_tx_limit: u64,
    pub spent_today: u64,
    /// UTC day index (unix_timestamp / 86400) that `spent_today` belongs to.
    pub current_day: i64,
    pub paused: bool,
    pub pending_count: u8,
    pub next_request_id: u64,
    pub total_spent: u64,
    pub bump: u8,
    /// Wallet addresses (token account owners) the agent may pay on its own.
    #[max_len(10)]
    pub allowlist: Vec<Pubkey>,
}

impl Vault {
    fn roll_day(&mut self, now: i64) {
        let today = now / SECONDS_PER_DAY;
        if today != self.current_day {
            self.current_day = today;
            self.spent_today = 0;
        }
    }
}

/// Optional extra rules for a vault (see `set_policy`).
#[account]
#[derive(InitSpace)]
pub struct Policy {
    pub vault: Pubkey,
    /// 0 = no limit.
    pub max_payments_per_day: u16,
    pub payments_today: u16,
    /// UTC day index that the counters belong to.
    pub current_day: i64,
    /// UTC hours [from, to) in which the agent may pay on its own; from == to = any time.
    pub active_from_hour: u8,
    pub active_to_hour: u8,
    pub bump: u8,
    #[max_len(10)]
    pub recipient_caps: Vec<RecipientCap>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct RecipientCap {
    pub recipient: Pubkey,
    pub daily_cap: u64,
    pub spent_today: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct RecipientCapInput {
    pub recipient: Pubkey,
    pub daily_cap: u64,
}

impl Policy {
    fn roll_day(&mut self, now: i64) {
        let today = now / SECONDS_PER_DAY;
        if today != self.current_day {
            self.current_day = today;
            self.payments_today = 0;
            for cap in self.recipient_caps.iter_mut() {
                cap.spent_today = 0;
            }
        }
    }

    /// `hour` is the UTC hour of the day (0–23).
    fn allows_hour(&self, hour: u8) -> bool {
        let (from, to) = (self.active_from_hour, self.active_to_hour);
        if from == to {
            true
        } else if from < to {
            hour >= from && hour < to
        } else {
            hour >= from || hour < to
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct PendingPayment {
    pub vault: Pubkey,
    pub id: u64,
    pub recipient: Pubkey,
    pub recipient_token_account: Pubkey,
    pub amount: u64,
    pub rent_payer: Pubkey,
    pub created_at: i64,
    pub bump: u8,
    #[max_len(64)]
    pub memo: String,
}

// ───────────────────────── accounts ─────────────────────────

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: only the address is stored; the agent signs later instructions.
    pub agent: UncheckedAccount<'info>,

    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        init,
        payer = owner,
        space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, owner.key().as_ref(), agent.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,

    #[account(
        init,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub depositor: Signer<'info>,

    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = mint
    )]
    pub vault: Account<'info, Vault>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        token::mint = mint,
        token::authority = depositor,
        token::token_program = token_program
    )]
    pub depositor_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,

    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = owner,
        has_one = mint
    )]
    pub vault: Account<'info, Vault>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        token::authority = owner,
        token::token_program = token_program
    )]
    pub owner_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct SetPolicy<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = owner
    )]
    pub vault: Account<'info, Vault>,

    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Policy::INIT_SPACE,
        seeds = [POLICY_SEED, vault.key().as_ref()],
        bump
    )]
    pub policy: Account<'info, Policy>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Pay<'info> {
    pub agent: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = agent,
        has_one = mint
    )]
    pub vault: Account<'info, Vault>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        token::token_program = token_program
    )]
    pub recipient_token_account: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: the vault's policy account (see `set_policy`), checked by its seeds
    /// and read in `enforce_policy`; empty when the owner never set a policy.
    #[account(mut, seeds = [POLICY_SEED, vault.key().as_ref()], bump)]
    pub policy: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct RequestApproval<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = agent,
        has_one = mint
    )]
    pub vault: Account<'info, Vault>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        token::mint = mint,
        token::token_program = token_program
    )]
    pub recipient_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init,
        payer = agent,
        space = 8 + PendingPayment::INIT_SPACE,
        seeds = [PENDING_SEED, vault.key().as_ref(), &vault.next_request_id.to_le_bytes()],
        bump
    )]
    pub pending: Account<'info, PendingPayment>,

    /// Escrow: holds the funds until the owner approves or rejects.
    #[account(
        init,
        payer = agent,
        associated_token::mint = mint,
        associated_token::authority = pending,
        associated_token::token_program = token_program
    )]
    pub escrow_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Owner releases the escrow to the recipient the agent asked to pay.
#[derive(Accounts)]
pub struct ApprovePayment<'info> {
    pub owner: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = owner,
        has_one = mint
    )]
    pub vault: Account<'info, Vault>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        seeds = [PENDING_SEED, vault.key().as_ref(), &pending.id.to_le_bytes()],
        bump = pending.bump,
        has_one = vault,
        has_one = rent_payer,
        close = rent_payer
    )]
    pub pending: Account<'info, PendingPayment>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = pending,
        associated_token::token_program = token_program
    )]
    pub escrow_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        address = pending.recipient_token_account @ VaultError::WrongDestination
    )]
    pub recipient_token_account: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: checked by `has_one = rent_payer`; receives the rent refunds.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,
}

/// Owner sends the escrow back to the vault.
#[derive(Accounts)]
pub struct RejectPayment<'info> {
    pub owner: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.agent.as_ref()],
        bump = vault.bump,
        has_one = owner,
        has_one = mint
    )]
    pub vault: Account<'info, Vault>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        seeds = [PENDING_SEED, vault.key().as_ref(), &pending.id.to_le_bytes()],
        bump = pending.bump,
        has_one = vault,
        has_one = rent_payer,
        close = rent_payer
    )]
    pub pending: Account<'info, PendingPayment>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = pending,
        associated_token::token_program = token_program
    )]
    pub escrow_token_account: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token_account: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: checked by `has_one = rent_payer`; receives the rent refunds.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,
}

// ───────────────────────── events ─────────────────────────

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub mint: Pubkey,
    pub daily_limit: u64,
    pub per_tx_limit: u64,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub from: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub amount: u64,
}

#[event]
pub struct AllowlistChanged {
    pub vault: Pubkey,
    pub recipient: Pubkey,
    pub added: bool,
}

#[event]
pub struct LimitsUpdated {
    pub vault: Pubkey,
    pub daily_limit: u64,
    pub per_tx_limit: u64,
}

#[event]
pub struct PauseChanged {
    pub vault: Pubkey,
    pub paused: bool,
}

#[event]
pub struct PolicyUpdated {
    pub vault: Pubkey,
    pub max_payments_per_day: u16,
    pub active_from_hour: u8,
    pub active_to_hour: u8,
    pub recipient_caps: Vec<RecipientCapInput>,
}

#[event]
pub struct PaymentMade {
    pub vault: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub spent_today: u64,
    pub memo: String,
}

#[event]
pub struct ApprovalRequested {
    pub vault: Pubkey,
    pub id: u64,
    pub recipient: Pubkey,
    pub amount: u64,
    pub memo: String,
}

#[event]
pub struct ApprovalResolved {
    pub vault: Pubkey,
    pub id: u64,
    pub approved: bool,
}

// ───────────────────────── errors ─────────────────────────

#[error_code]
pub enum VaultError {
    #[msg("Per-transaction limit cannot exceed the daily limit")]
    InvalidLimits,
    #[msg("The agent key must differ from the owner key")]
    AgentIsOwner,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Memo is longer than 64 bytes")]
    MemoTooLong,
    #[msg("Vault is paused by its owner")]
    VaultPaused,
    #[msg("Recipient is not in the allowlist; request owner approval instead")]
    RecipientNotAllowed,
    #[msg("Amount exceeds the per-transaction limit; request owner approval instead")]
    ExceedsPerTxLimit,
    #[msg("Amount exceeds what is left of the daily limit; request owner approval instead")]
    ExceedsDailyLimit,
    #[msg("Recipient is already in the allowlist")]
    AlreadyAllowed,
    #[msg("Allowlist is full")]
    AllowlistFull,
    #[msg("Recipient is not in the allowlist")]
    NotInAllowlist,
    #[msg("Too many approval requests are waiting; the owner must resolve some first")]
    TooManyPending,
    #[msg("Destination token account does not match this action")]
    WrongDestination,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Outside the hours in which the agent may pay on its own; request owner approval instead")]
    OutsideActiveHours,
    #[msg("The agent has made its maximum number of payments today; request owner approval instead")]
    TooManyPaymentsToday,
    #[msg("Amount exceeds today's cap for this recipient; request owner approval instead")]
    ExceedsRecipientCap,
    #[msg("Invalid policy: hours must be 0-23, at most 10 caps, each above zero and for a different recipient")]
    InvalidPolicy,
}
