import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
export default {
  reactStrictMode: true,
  outputFileTracingRoot: here,
  webpack: (config, { isServer }) => {
    // @anchor-lang/core references Node built-ins it never uses in the browser.
    if (!isServer) config.resolve.fallback = { ...config.resolve.fallback, fs: false, path: false, os: false, crypto: false };
    // Optional Privy integration we do not use (Farcaster mini apps).
    config.resolve.alias = { ...config.resolve.alias, "@farcaster/mini-app-solana": false };
    return config;
  },
};
