/**
 * Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// Launches real tokens on Arc Testnet, and deploys them on Ethereum Sepolia from Arc, through the
// same code the app runs.

import { isAddressEqual, zeroAddress, type PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { setupOn, setupStepsOn, type SavedAsset } from "@/lib/assets";
import { ARC_TESTNET, ETHEREUM_SEPOLIA } from "@/lib/chains";
import { crossChainTokenAbi, crossChainTokenServiceAbi, tokenManagerAbi } from "./abis";
import { CROSS_CHAIN_TOKEN_SERVICE } from "./config";
import { newSalt } from "./encoding";
import { findTokenManager } from "./service";
import { computeCrossChainId, continueSetup } from "./setup";
import {
  account,
  iris,
  launch,
  launchOn,
  memoryRecords,
  newAsset,
  publicClient,
  sepoliaClient,
  wagmiConfig,
} from "./testnet-support";

vi.mock("./wallet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./wallet")>()),
  walletFor: vi.fn(),
}));

const COMMUNITY = { type: "community", description: "Testnet check", decimals: 6 } as const;
// Circle delivered remote deploys in a few minutes in its quickstart.
const ENABLE_TIMEOUT_MS = 15 * 60 * 1000;

// The token the service resolves the asset's ID to on the chain, with its TokenManager.
async function deployedOn(client: PublicClient, asset: SavedAsset) {
  const tokenManager = await findTokenManager(client, asset.crossChainId);
  if (!tokenManager) throw new Error("CCTP doesn't know the token on this chain");
  const token = await client.readContract({
    address: CROSS_CHAIN_TOKEN_SERVICE,
    abi: crossChainTokenServiceAbi,
    functionName: "resolveTokenAddress",
    args: [asset.crossChainId],
  });
  return { token, tokenManager };
}

describe("launch on Arc Testnet", () => {
  it("deploys a native CCTP token the issuer owns and mints, in one transaction", async () => {
    const asset = await launch({ ...COMMUNITY, name: "Spike Native", symbol: "SPKN" });
    expect(setupOn(asset, ARC_TESTNET.id).transactions).toHaveLength(setupStepsOn(ARC_TESTNET).length);
    const { token, tokenManager } = await deployedOn(publicClient, asset);
    expect(isAddressEqual(token, asset.deployments[0].tokenAddress)).toBe(true);

    const read = { address: token, abi: crossChainTokenAbi } as const;
    expect(await publicClient.readContract({ ...read, functionName: "owner" })).toBe(account.address);
    expect(await publicClient.readContract({ ...read, functionName: "isMinter", args: [account.address] })).toBe(true);
    expect(await publicClient.readContract({ ...read, functionName: "isMinter", args: [tokenManager] })).toBe(true);
    expect(await publicClient.readContract({ ...read, functionName: "totalSupply" })).toBe(BigInt(0));
    expect(await publicClient.readContract({ address: tokenManager, abi: tokenManagerAbi, functionName: "rateLimit" })).toBe(
      BigInt(1_000_000) * BigInt(10) ** BigInt(6),
    );
  });

  it("saves the deploy when it landed but wasn't saved, without deploying again", async () => {
    const salt = newSalt();
    const config = { ...COMMUNITY, name: "Spike Resume", symbol: "SPKR" };
    const records = memoryRecords(
      newAsset(config, salt, await computeCrossChainId(publicClient, account.address, salt)),
      { chainId: ARC_TESTNET.id, step: 0 },
    );
    await expect(continueSetup("asset", ARC_TESTNET, wagmiConfig, records, iris)).rejects.toThrow("page closed");
    expect(setupOn(records.current(), ARC_TESTNET.id).transactions).toHaveLength(0);

    const nonceBefore = await publicClient.getTransactionCount({ address: account.address });
    await continueSetup("asset", ARC_TESTNET, wagmiConfig, records, iris);
    const [deploy] = setupOn(records.current(), ARC_TESTNET.id).transactions;
    // The saved hash is the real deploy, found from the service's event.
    const sent = await publicClient.getTransaction({ hash: deploy });
    expect(sent.to?.toLowerCase()).toBe(CROSS_CHAIN_TOKEN_SERVICE.toLowerCase());
    expect(await publicClient.getTransactionCount({ address: account.address })).toBe(nonceBefore);
  });
});

// Spends about 0.4 USDC on Arc per deploy, and no Sepolia ETH unless Circle can't deliver. Run it
// alone with -t "Ethereum Sepolia".
describe("enable Ethereum Sepolia from Arc", () => {
  it("deploys there from Arc, with no owner or minter but CCTP's", { timeout: ENABLE_TIMEOUT_MS }, async () => {
    const sepoliaNonceBefore = await sepoliaClient.getTransactionCount({ address: account.address });
    const asset = (await launchOn({ ...COMMUNITY, name: "Spike Remote", symbol: "SPKE" }, [ETHEREUM_SEPOLIA])).current();
    expect(setupOn(asset, ETHEREUM_SEPOLIA.id).transactions).toHaveLength(setupStepsOn(ETHEREUM_SEPOLIA).length);
    const saved = asset.deployments.find((deployment) => deployment.chainId === ETHEREUM_SEPOLIA.id)?.tokenAddress;
    if (!saved) throw new Error("No token was saved on Ethereum Sepolia");

    // Same issuer and salt, so CCTP knows the Sepolia token by Arc's cross-chain ID.
    expect(await computeCrossChainId(sepoliaClient, account.address, asset.salt)).toBe(asset.crossChainId);
    const { token, tokenManager } = await deployedOn(sepoliaClient, asset);
    expect(isAddressEqual(token, saved)).toBe(true);
    const read = { address: token, abi: crossChainTokenAbi } as const;
    expect(await sepoliaClient.readContract({ ...read, functionName: "owner" })).toBe(zeroAddress);
    expect(await sepoliaClient.readContract({ ...read, functionName: "isMinter", args: [account.address] })).toBe(false);
    expect(await sepoliaClient.readContract({ ...read, functionName: "isMinter", args: [tokenManager] })).toBe(true);
    expect(await sepoliaClient.readContract({ address: tokenManager, abi: tokenManagerAbi, functionName: "rateLimit" })).toBeGreaterThan(BigInt(0));
    // Circle delivered it, so the wallet sent nothing on Sepolia.
    expect(await sepoliaClient.getTransactionCount({ address: account.address })).toBe(sepoliaNonceBefore);
  });

  it("saves a remote deploy that landed unsaved, without paying Circle again", { timeout: ENABLE_TIMEOUT_MS }, async () => {
    const launched = await launchOn({ ...COMMUNITY, name: "Spike Lost Remote", symbol: "SPKO" });
    const records = memoryRecords(launched.current(), { chainId: ETHEREUM_SEPOLIA.id, step: 0 });
    await expect(continueSetup("asset", ETHEREUM_SEPOLIA, wagmiConfig, records, iris)).rejects.toThrow("page closed");
    expect(setupOn(records.current(), ETHEREUM_SEPOLIA.id).transactions).toHaveLength(0);

    const nonceBefore = await publicClient.getTransactionCount({ address: account.address });
    await continueSetup("asset", ETHEREUM_SEPOLIA, wagmiConfig, records, iris);
    expect(setupOn(records.current(), ETHEREUM_SEPOLIA.id).transactions).toHaveLength(setupStepsOn(ETHEREUM_SEPOLIA).length);
    // Nothing more was sent on Arc: the lost remote deploy was found from its event.
    expect(await publicClient.getTransactionCount({ address: account.address })).toBe(nonceBefore);
  });
});
