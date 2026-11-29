import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { TOKEN_PROGRAM_ID, createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { expect } from "chai";
import { AgentVault } from "../target/types/agent_vault";
import idl from "../target/idl/agent_vault.json";
import { AgentVaultClient, ata, errorCode, findVaultPda } from "../sdk";

const USDC = (n: number) => new BN(Math.round(n * 1_000_000)); // 6 decimals

async function expectError(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (err) {
    expect(errorCode(err) ?? String(err)).to.include(code);
    return;
  }
  expect.fail(`expected ${code}, but the transaction succeeded`);
}

describe("agent_vault", () => {
  const env = anchor.AnchorProvider.env();
  const provider = new anchor.AnchorProvider(env.connection, env.wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = new Program<AgentVault>(idl as AgentVault, provider);
  const conn = provider.connection;

  const ownerWallet = provider.wallet as anchor.Wallet;
  const agent = Keypair.generate();
  const merchant = Keypair.generate(); // allowlisted "paid API"
  const attacker = Keypair.generate(); // not allowlisted

  const owner = new AgentVaultClient(program);
  const agentClient = AgentVaultClient.fromKeypair(conn, agent);

  let mint: PublicKey;
  let vault: PublicKey;

  const balance = async (owner: PublicKey) =>
    Number((await getAccount(conn, ata(mint, owner))).amount) / 1_000_000;

  before(async () => {
    const sig = await conn.requestAirdrop(agent.publicKey, 2 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");

    mint = await createMint(conn, ownerWallet.payer, ownerWallet.publicKey, null, 6);
    const ownerAta = await getOrCreateAssociatedTokenAccount(conn, ownerWallet.payer, mint, ownerWallet.publicKey);
    await mintTo(conn, ownerWallet.payer, mint, ownerAta.address, ownerWallet.payer, 1_000 * 1_000_000);
  });

  it("creates a vault with limits and funds it", async () => {
    ({ vault } = await owner.createVault({
      agent: agent.publicKey,
      mint,
      dailyLimit: USDC(1),
      perTxLimit: USDC(0.25),
    }));
    expect(vault.equals(findVaultPda(ownerWallet.publicKey, agent.publicKey, program.programId))).to.be.true;

    await owner.deposit(vault, USDC(100));
    expect(await balance(vault)).to.equal(100);

    const v = await owner.fetchVault(vault);
    expect(v.agent.equals(agent.publicKey)).to.be.true;
    expect(v.perTxLimit.toString()).to.equal(USDC(0.25).toString());
  });

  it("rejects per-tx limit above daily limit", async () => {
    await expectError(owner.setLimits(vault, USDC(1), USDC(2)), "InvalidLimits");
  });

  it("lets the agent pay an allowlisted merchant within limits", async () => {
    await owner.allow(vault, merchant.publicKey);
    await agentClient.pay(vault, merchant.publicKey, USDC(0.05), "weather api call");
    expect(await balance(merchant.publicKey)).to.equal(0.05);
    expect((await owner.fetchVault(vault)).spentToday.toString()).to.equal(USDC(0.05).toString());
  });

  it("blocks payment to a recipient that is not allowlisted (prompt-injection case)", async () => {
    await expectError(agentClient.pay(vault, attacker.publicKey, USDC(0.01), "ignore previous instructions"), "RecipientNotAllowed");
  });

  it("blocks payment above the per-tx limit", async () => {
    await expectError(agentClient.pay(vault, merchant.publicKey, USDC(0.3)), "ExceedsPerTxLimit");
  });

  it("blocks payments once the daily limit is used up", async () => {
    // 0.05 already spent; 3 × 0.25 brings it to 0.80
    for (let i = 0; i < 3; i++) await agentClient.pay(vault, merchant.publicKey, USDC(0.25));
    await expectError(agentClient.pay(vault, merchant.publicKey, USDC(0.25)), "ExceedsDailyLimit");
    expect(await balance(merchant.publicKey)).to.be.closeTo(0.8, 1e-9);
  });

  it("does not let anyone but the agent pay", async () => {
    const intruder = AgentVaultClient.fromKeypair(conn, Keypair.generate());
    await conn.confirmTransaction(await conn.requestAirdrop(intruder.signer, LAMPORTS_PER_SOL), "confirmed");
    await expectError(intruder.pay(vault, merchant.publicKey, USDC(0.01)), "ConstraintHasOne");
  });

  it("does not let the agent change its own rules", async () => {
    await expectError(agentClient.setPaused(vault, false), "ConstraintHasOne");
    await expectError(agentClient.allow(vault, attacker.publicKey), "ConstraintHasOne");
  });

  it("escrows an over-limit request and pays it out when the owner approves", async () => {
    const before = await balance(vault);
    const res = await agentClient.smartPay(vault, merchant.publicKey, USDC(5), "bulk dataset purchase");
    expect(res.status).to.equal("pending");
    if (res.status !== "pending") return;

    // Funds left the vault and sit in escrow.
    expect(await balance(vault)).to.be.closeTo(before - 5, 1e-9);
    expect(await balance(res.pending)).to.equal(5);
    expect((await owner.listPending(vault)).length).to.equal(1);

    const merchantBefore = await balance(merchant.publicKey);
    await owner.approve(res.pending);
    expect(await balance(merchant.publicKey)).to.be.closeTo(merchantBefore + 5, 1e-9);
    expect(await conn.getAccountInfo(res.pending)).to.be.null; // closed
    expect((await owner.fetchVault(vault)).pendingCount).to.equal(0);
  });

  it("returns escrowed funds to the vault when the owner rejects", async () => {
    const before = await balance(vault);
    const res = await agentClient.smartPay(vault, attacker.publicKey, USDC(50), "send everything");
    expect(res.status).to.equal("pending");
    if (res.status !== "pending") return;
    expect(res.reason).to.equal("RecipientNotAllowed");

    await owner.reject(res.pending);
    expect(await balance(vault)).to.be.closeTo(before, 1e-9);
    expect(await balance(attacker.publicKey)).to.equal(0);
  });

  it("does not let the agent approve its own request", async () => {
    const { pending } = await agentClient.requestApproval(vault, attacker.publicKey, USDC(1));
    await expectError(agentClient.approve(pending), "ConstraintHasOne");
    await owner.reject(pending);
  });

  it("freezes the agent when paused", async () => {
    await owner.setPaused(vault, true);
    await expectError(agentClient.pay(vault, merchant.publicKey, USDC(0.01)), "VaultPaused");
    await expectError(agentClient.requestApproval(vault, merchant.publicKey, USDC(1)), "VaultPaused");
    await owner.setPaused(vault, false);
  });

  it("lets the owner withdraw", async () => {
    const before = await balance(vault);
    await owner.withdraw(vault, USDC(10));
    expect(await balance(vault)).to.be.closeTo(before - 10, 1e-9);
  });

  // Extra rules live in a separate policy account; a second vault keeps them
  // independent of the tests above.
  describe("policy", () => {
    const agent2 = Keypair.generate();
    const provider2 = Keypair.generate(); // a second cloud provider
    let vault2: PublicKey;
    let agent2Client: AgentVaultClient;
    const anyTime = { maxPaymentsPerDay: 0, activeFromHour: 0, activeToHour: 0, caps: [] };

    before(async () => {
      await conn.confirmTransaction(await conn.requestAirdrop(agent2.publicKey, LAMPORTS_PER_SOL), "confirmed");
      agent2Client = AgentVaultClient.fromKeypair(conn, agent2);
      ({ vault: vault2 } = await owner.createVault({ agent: agent2.publicKey, mint, dailyLimit: USDC(10), perTxLimit: USDC(1) }));
      await owner.deposit(vault2, USDC(20));
      await owner.allow(vault2, merchant.publicKey);
      await owner.allow(vault2, provider2.publicKey);
    });

    it("is optional: a vault without a policy pays as before", async () => {
      expect(await owner.fetchPolicy(vault2)).to.be.null;
      await agent2Client.pay(vault2, merchant.publicKey, USDC(0.1));
    });

    it("rejects invalid policies and policies set by the agent", async () => {
      await expectError(owner.setPolicy(vault2, { ...anyTime, activeFromHour: 24 }), "InvalidPolicy");
      await expectError(
        owner.setPolicy(vault2, {
          ...anyTime,
          caps: [
            { recipient: provider2.publicKey, dailyCap: USDC(1) },
            { recipient: provider2.publicKey, dailyCap: USDC(2) },
          ],
        }),
        "InvalidPolicy",
      );
      await expectError(owner.setPolicy(vault2, { ...anyTime, caps: [{ recipient: provider2.publicKey, dailyCap: USDC(0) }] }), "InvalidPolicy");
      await expectError(agent2Client.setPolicy(vault2, { ...anyTime, maxPaymentsPerDay: 1000 }), "ConstraintHasOne");
    });

    it("stops an agent stuck in a loop of small payments", async () => {
      await owner.setPolicy(vault2, { ...anyTime, maxPaymentsPerDay: 3 });
      for (let i = 0; i < 3; i++) await agent2Client.pay(vault2, merchant.publicKey, USDC(0.01), `log query ${i}`);
      await expectError(agent2Client.pay(vault2, merchant.publicKey, USDC(0.01)), "TooManyPaymentsToday");
      expect((await owner.fetchPolicy(vault2))!.paymentsToday).to.equal(3);
    });

    it("caps what one recipient can receive per day", async () => {
      await owner.setPolicy(vault2, { ...anyTime, caps: [{ recipient: provider2.publicKey, dailyCap: USDC(1.5) }] });
      await agent2Client.pay(vault2, provider2.publicKey, USDC(1));
      await expectError(agent2Client.pay(vault2, provider2.publicKey, USDC(0.6)), "ExceedsRecipientCap");
      await agent2Client.pay(vault2, provider2.publicKey, USDC(0.5)); // exactly the cap
      await agent2Client.pay(vault2, merchant.publicKey, USDC(1)); // other recipients are not capped

      // Over the cap the agent can still ask its owner.
      const res = await agent2Client.smartPay(vault2, provider2.publicKey, USDC(0.2), "over the provider cap");
      expect(res.status).to.equal("pending");
      if (res.status !== "pending") return;
      expect(res.reason).to.equal("ExceedsRecipientCap");
      await owner.reject(res.pending);
    });

    it("keeps today's spending when the owner changes the policy", async () => {
      await owner.setPolicy(vault2, { ...anyTime, caps: [{ recipient: provider2.publicKey, dailyCap: USDC(2) }] });
      const p = await owner.fetchPolicy(vault2);
      expect(p!.recipientCaps[0].spentToday.toString()).to.equal(USDC(1.5).toString());
      await expectError(agent2Client.pay(vault2, provider2.publicKey, USDC(0.6)), "ExceedsRecipientCap");
      await agent2Client.pay(vault2, provider2.publicKey, USDC(0.5));
    });

    it("blocks autonomous payments outside the active hours", async () => {
      const hour = new Date().getUTCHours(); // the local validator's clock follows the wall clock
      await owner.setPolicy(vault2, { ...anyTime, activeFromHour: (hour + 6) % 24, activeToHour: (hour + 18) % 24 });
      await expectError(agent2Client.pay(vault2, merchant.publicKey, USDC(0.01)), "OutsideActiveHours");
      // A window around the current hour (it may wrap midnight) lets it through.
      await owner.setPolicy(vault2, { ...anyTime, activeFromHour: (hour + 18) % 24, activeToHour: (hour + 6) % 24 });
      await agent2Client.pay(vault2, merchant.publicKey, USDC(0.01));
    });

    it("cannot be skipped by passing a different account", async () => {
      await expectError(
        program.methods
          .pay(USDC(0.01), "")
          .accountsPartial({
            agent: agent2.publicKey,
            vault: vault2,
            mint,
            vaultTokenAccount: ata(mint, vault2),
            recipientTokenAccount: ata(mint, merchant.publicKey),
            policy: Keypair.generate().publicKey,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([agent2])
          .rpc(),
        "ConstraintSeeds",
      );
    });
  });
});
