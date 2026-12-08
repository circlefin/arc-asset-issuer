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

import {
  encodeAbiParameters,
  getAbiItem,
  getAddress,
  maxUint256,
  toEventSelector,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { setupOn, type AssetConfig, type ChainSetup, type SavedAsset, type SetupStepState } from "@/lib/assets";
import { ARC_TESTNET, BASE_SEPOLIA, type Chain, type ChainId } from "@/lib/chains";
import { crossChainTokenServiceAbi } from "./abis";
import { CROSS_CHAIN_TOKEN_SERVICE, MESSAGE_TRANSMITTER } from "./config";
import { packAddress } from "./encoding";
import {
  decodeSent,
  fakeChains,
  revertWith,
  walletOn,
  type ContractCall,
  type FakeLog,
  type FakeNode,
  type SentTransaction,
} from "./fake-chain";
import { DEPLOY_REMOTE_GAS } from "./gas";
import type { FoundMessage, Quote } from "./iris";
import { findTokenManager } from "./service";
import {
  computeCrossChainId,
  continueSetup,
  deploymentParams,
  estimateLaunchCost,
  estimateNetworkCost,
  sendSetupStep,
  type SetupIris,
} from "./setup";
import { publicFor, walletFor } from "./wallet";

vi.mock("./wallet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./wallet")>()),
  walletFor: vi.fn(),
}));

const ISSUER: Address = "0x2F12BD0F9dE5B3490e77Bf1871F736954610B78c";
const TOKEN = getAddress("0xcb33f3ddee40e4fcbccdfa67cd821e8ee346050c");
const TOKEN_MANAGER = getAddress("0x046e0672bebdf0b4c7c62504d162b58ecc705007");
const CROSS_CHAIN_ID: Hex = "0x532ac314e8a331188800dfbe333ac4b7ec8be2384311ed534390ff4823d3e93b";
const SALT: Hex = `0x${"5a".repeat(32)}`;
const DEPLOY_SALT: Hex = `0x${"de".repeat(32)}`;
const DEPLOY_HASH: Hash = `0x${"d1".repeat(32)}`;
const SENT_HASH: Hash = `0x${"e2".repeat(32)}`;
const REMOTE_DEPLOY_HASH: Hash = `0x${"f3".repeat(32)}`;
const FORWARD_HASH: Hash = `0x${"b5".repeat(32)}`;
const RESENT_HASH: Hash = `0x${"c6".repeat(32)}`;
const SPED_UP_HASH: Hash = `0x${"a4".repeat(32)}`;
const NONCE: Hex = `0x${"77".repeat(32)}`;
const FEE = BigInt(270_788_000_000_000_000);
const QUOTE: Quote = { signedQuote: "0x0102", feeTotal: FEE, forwarded: true };
// Arc's gas token has 18 decimals, so this is plenty for the fee and gas.
const FUNDED = BigInt(10) ** BigInt(18);

const COMMUNITY: AssetConfig = { type: "community", name: "Meme", symbol: "MEME", description: "A test token", decimals: 6 };

type Progress = Pick<SavedAsset, "setups" | "deployments">;

// One chain's saved setup.
function setupsOn(chain: Chain, transactions: Hash[], sent: ChainSetup["sent"] = null): Progress["setups"] {
  return { [chain.id]: { transactions, sent } };
}

const NOT_DEPLOYED: Progress = { setups: {}, deployments: [] };
// Arc is done, so other networks can be enabled.
const ARC_ENABLED: Progress = {
  setups: setupsOn(ARC_TESTNET, [DEPLOY_HASH]),
  deployments: [{ chainId: ARC_TESTNET.id, tokenAddress: TOKEN }],
};
// The remote deploy to Base Sepolia landed on Arc; Circle's delivery is next.
const BASE_SENT: Progress = { ...ARC_ENABLED, setups: { ...ARC_ENABLED.setups, ...setupsOn(BASE_SEPOLIA, [REMOTE_DEPLOY_HASH]) } };

function makeAsset(progress: Progress = NOT_DEPLOYED, config: AssetConfig = COMMUNITY): SavedAsset {
  return {
    ...config,
    id: "7d4c8a52-3f0e-4b1a-9a8e-1c2d3e4f5a6b",
    issuer: ISSUER,
    imageUrl: "https://example.com/meme.png",
    createdAt: new Date("2026-10-21T00:00:00Z"),
    crossChainId: CROSS_CHAIN_ID,
    salt: SALT,
    ...progress,
  };
}

// Answers the reads and simulations setup makes. `deployed` says whether the token is on the
// node's chain yet, and `delivered` whether the remote deploy's message was used there.
function answerSetupReads(node: FakeNode, state: { deployed: () => boolean; delivered?: () => boolean }) {
  node.read.mockImplementation(({ functionName, args }: ContractCall) => {
    if (functionName === "customTokenDeploySalt") return DEPLOY_SALT;
    if (functionName === "crossChainTokenId") return args[1] === DEPLOY_SALT ? CROSS_CHAIN_ID : SALT;
    if (functionName === "resolveTokenManager") {
      if (state.deployed()) return TOKEN_MANAGER;
      throw revertWith(crossChainTokenServiceAbi, "TokenNotRegistered", [CROSS_CHAIN_ID]);
    }
    if (functionName === "resolveTokenAddress") return TOKEN;
    if (functionName === "deployCrossChainToken" || functionName === "deployRemoteCrossChainToken") return CROSS_CHAIN_ID;
    if (functionName === "usedNonces") return state.delivered?.() ? BigInt(1) : BigInt(0);
    if (functionName === "receiveMessage") return true;
    throw new Error(`Unexpected read ${functionName}`);
  });
}

// Iris's answer once it attested the remote deploy, with Circle's forward as given.
function attested(forward: Partial<Extract<FoundMessage, { state: "attested" }>> = {}): FoundMessage {
  return {
    state: "attested",
    message: "0xabcd",
    attestation: "0xef01",
    nonce: NONCE,
    forwardHash: null,
    forwarded: true,
    forwardState: null,
    ...forward,
  };
}

let chains: ReturnType<typeof fakeChains>;
let arc: FakeNode;
let base: FakeNode;
let iris: { quoteDeployment: Mock<SetupIris["quoteDeployment"]>; findMessage: Mock<SetupIris["findMessage"]> };

beforeEach(() => {
  vi.clearAllMocks();
  chains = fakeChains();
  arc = chains.arc;
  base = chains.base;
  arc.nextHash.mockReturnValue(SENT_HASH);
  base.nextHash.mockReturnValue(SENT_HASH);
  arc.nativeBalance = FUNDED;
  // The token appears on Arc once the deploy is sent. Base waits for the delivery.
  answerSetupReads(arc, { deployed: () => arc.sent.length > 0 });
  answerSetupReads(base, { deployed: () => false });
  iris = {
    quoteDeployment: vi.fn<SetupIris["quoteDeployment"]>(async () => QUOTE),
    findMessage: vi.fn<SetupIris["findMessage"]>(async () => attested({ forwardHash: FORWARD_HASH, forwardState: "COMPLETE" })),
  };
  // The wallet signs on whichever chain it's asked for.
  vi.mocked(walletFor).mockImplementation(async (_config, chain) =>
    walletOn(chain.id === BASE_SEPOLIA.id ? base : arc, ISSUER),
  );
});

afterEach(() => vi.useRealTimers());

function arcClient() {
  return publicFor(chains.wagmiConfig, ARC_TESTNET);
}

// The one transaction the wallet sent on the node, decoded.
function onlySent(node: FakeNode = arc) {
  expect(node.sent).toHaveLength(1);
  return { to: node.sent[0].to, value: node.sent[0].value, ...decodeSent(node.sent[0]) };
}

describe("findTokenManager", () => {
  it("is null when the token isn't deployed on the chain", async () => {
    answerSetupReads(arc, { deployed: () => false });
    await expect(findTokenManager(arcClient(), CROSS_CHAIN_ID)).resolves.toBeNull();
  });

  it("rethrows a failed read instead of reporting the token as missing", async () => {
    arc.read.mockImplementation(() => {
      throw new Error("fetch failed");
    });
    await expect(findTokenManager(arcClient(), CROSS_CHAIN_ID)).rejects.toThrow("fetch failed");
  });
});

describe("computeCrossChainId", () => {
  it("derives the ID from the deploy salt, not the raw salt", async () => {
    await expect(computeCrossChainId(arcClient(), ISSUER, SALT)).resolves.toBe(CROSS_CHAIN_ID);
  });
});

describe("deploymentParams", () => {
  const issuer = packAddress(ISSUER);
  const limits = { rateLimit: BigInt(1_000_000) * BigInt(10) ** BigInt(6), maxTransferAmount: maxUint256 };

  it("makes the issuer Arc's token owner and minter, and its TokenManager's owner and operator", () => {
    expect(deploymentParams(makeAsset(), ARC_TESTNET)).toEqual({
      tokenManagerType: 0,
      tokenManagerOwner: issuer,
      tokenManagerOperator: issuer,
      tokenOwner: issuer,
      tokenMinter: issuer,
      tokenManagerSettings: limits,
    });
  });

  // An ownerless token can never be given an owner who could add a minter.
  it("leaves another network's token with no owner and no minter, so only Arc issues supply", () => {
    expect(deploymentParams(makeAsset(), BASE_SEPOLIA)).toEqual({
      tokenManagerType: 0,
      tokenManagerOwner: issuer,
      tokenManagerOperator: issuer,
      tokenOwner: "0x",
      tokenMinter: "0x",
      tokenManagerSettings: limits,
    });
  });
});

describe("sendSetupStep", () => {
  it("deploys on Arc through CCTP's service, paying only gas, and returns the hash it sent", async () => {
    const result = await sendSetupStep(makeAsset(), ARC_TESTNET, 0, chains.wagmiConfig, iris);
    const sent = onlySent();
    expect(sent.to).toBe(CROSS_CHAIN_TOKEN_SERVICE);
    expect(sent.value).toBe(BigInt(0));
    if (sent.functionName !== "deployCrossChainToken") throw new Error(`Sent ${sent.functionName}`);
    expect(sent.args).toEqual([SALT, "Meme", "MEME", 6, deploymentParams(makeAsset(), ARC_TESTNET)]);
    expect(arc.sent[0].from).toBe(ISSUER);
    expect(result).toBe(SENT_HASH);
    expect(iris.quoteDeployment).not.toHaveBeenCalled();
  });

  it("deploys a real-world asset the same way, with its details kept off the chain", async () => {
    const realWorld: AssetConfig = {
      ...COMMUNITY,
      type: "real-world",
      realWorld: { issuerName: "Demo Treasury LLC", category: "Treasury bills", underlyingDescription: "Simulated T-bills", documentUrl: null },
    };
    await sendSetupStep(makeAsset(NOT_DEPLOYED, realWorld), ARC_TESTNET, 0, chains.wagmiConfig, iris);
    const sent = onlySent();
    if (sent.functionName !== "deployCrossChainToken") throw new Error(`Sent ${sent.functionName}`);
    expect(sent.args.slice(0, 4)).toEqual([SALT, "Meme", "MEME", 6]);
  });

  it("refuses to sign with a wallet account other than the issuer", async () => {
    vi.mocked(walletFor).mockResolvedValue(walletOn(arc, "0x1111111111111111111111111111111111111111"));
    await expect(sendSetupStep(makeAsset(), ARC_TESTNET, 0, chains.wagmiConfig, iris)).rejects.toThrow(
      `Switch your wallet to the issuer account ${ISSUER}`,
    );
    expect(arc.sent).toHaveLength(0);
  });

  it("refuses to set up another network before Arc is enabled, before asking the wallet", async () => {
    await expect(sendSetupStep(makeAsset(), BASE_SEPOLIA, 0, chains.wagmiConfig, iris)).rejects.toThrow(
      "Finish setting MEME up on Arc Testnet",
    );
    expect(walletFor).not.toHaveBeenCalled();
    expect(arc.sent).toHaveLength(0);
  });

  it("sends another network's deploy from Arc, paying Circle's quoted fee and refunding to the issuer", async () => {
    await sendSetupStep(makeAsset(ARC_ENABLED), BASE_SEPOLIA, 0, chains.wagmiConfig, iris);
    expect(iris.quoteDeployment).toHaveBeenCalledWith({ crossChainId: CROSS_CHAIN_ID, source: ARC_TESTNET, destination: BASE_SEPOLIA });
    expect(base.sent).toHaveLength(0);
    const sent = onlySent();
    expect(sent.to).toBe(CROSS_CHAIN_TOKEN_SERVICE);
    expect(sent.value).toBe(FEE);
    if (sent.functionName !== "deployRemoteCrossChainToken") throw new Error(`Sent ${sent.functionName}`);
    expect(sent.args).toEqual([
      SALT,
      BASE_SEPOLIA.cctpDomain,
      "Meme",
      "MEME",
      6,
      deploymentParams(makeAsset(), BASE_SEPOLIA),
      { signedQuote: QUOTE.signedQuote, refundAddress: ISSUER },
    ]);
  });

  it("won't sign if the refreshed quote requires manual delivery and the estimate showed forwarding", async () => {
    const asset = makeAsset(ARC_ENABLED);
    await expect(estimateNetworkCost(asset, BASE_SEPOLIA, chains.wagmiConfig, iris)).resolves.toMatchObject({ forwarded: true });
    iris.quoteDeployment.mockResolvedValueOnce({ ...QUOTE, forwarded: false });

    await expect(sendSetupStep(asset, BASE_SEPOLIA, 0, chains.wagmiConfig, iris)).rejects.toThrow(
      "You'll need ETH on Base Sepolia to deliver it",
    );
    expect(arc.read).not.toHaveBeenCalledWith(expect.objectContaining({ functionName: "deployRemoteCrossChainToken" }));
    expect(arc.sent).toHaveLength(0);
  });

  it("submits a quote without forwarding after the issuer opts into manual delivery", async () => {
    iris.quoteDeployment.mockResolvedValueOnce({ ...QUOTE, forwarded: false });

    await sendSetupStep(makeAsset(ARC_ENABLED), BASE_SEPOLIA, 0, chains.wagmiConfig, iris, { allowManualDelivery: true });

    expect(onlySent()).toMatchObject({ functionName: "deployRemoteCrossChainToken", value: FEE });
  });

  it("stops before signing when the wallet can't pay Circle's fee and the gas on Arc", async () => {
    arc.nativeBalance = FEE;
    await expect(sendSetupStep(makeAsset(ARC_ENABLED), BASE_SEPOLIA, 0, chains.wagmiConfig, iris)).rejects.toThrow(
      /Deploying on Base Sepolia needs .* USDC on Arc Testnet for Circle's fee and gas/,
    );
    expect(arc.sent).toHaveLength(0);
  });

  it("returns Circle's delivery once the message is used on the network, sending nothing", async () => {
    answerSetupReads(base, { deployed: () => true, delivered: () => true });
    const result = await sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris);
    expect(result).toBe(FORWARD_HASH);
    expect(iris.findMessage).toHaveBeenCalledWith({ source: ARC_TESTNET, destination: BASE_SEPOLIA }, REMOTE_DEPLOY_HASH);
    expect(arc.sent).toHaveLength(0);
    expect(base.sent).toHaveLength(0);
  });

  it("waits on Circle while it forwards, then returns its delivery", async () => {
    let checks = 0;
    // The remote deploy landed just now, so Circle is still inside its forward window.
    arc.timestampOf.mockReturnValue(BigInt(Math.floor(Date.now() / 1000)));
    answerSetupReads(base, { deployed: () => false, delivered: () => ++checks > 1 });
    iris.findMessage
      .mockResolvedValueOnce(attested())
      .mockResolvedValue(attested({ forwardHash: FORWARD_HASH, forwardState: "COMPLETE" }));
    const result = await sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris, { pollIntervalMs: 0 });
    expect(result).toBe(FORWARD_HASH);
    expect(base.sent).toHaveLength(0);
  });

  it("delivers from the wallet when Circle doesn't forward the deploy", async () => {
    base.nativeBalance = FUNDED;
    iris.findMessage.mockResolvedValue(attested({ forwarded: false }));
    const result = await sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris);
    expect(result).toBe(SENT_HASH);
    const sent = onlySent(base);
    expect(sent.to).toBe(MESSAGE_TRANSMITTER);
    if (sent.functionName !== "receiveMessage") throw new Error(`Sent ${sent.functionName}`);
    expect(sent.args).toEqual(["0xabcd", "0xef01"]);
  });

  it("delivers from the wallet once Circle's forward times out", async () => {
    base.nativeBalance = FUNDED;
    iris.findMessage.mockResolvedValue(attested());
    await sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris, { forwardTimeoutMs: 0 });
    expect(onlySent(base).functionName).toBe("receiveMessage");
  });

  it("delivers right away on a resume once the forward window since the remote deploy has passed", async () => {
    base.nativeBalance = FUNDED;
    // Circle still says it's forwarding, but the deploy landed 11 minutes ago.
    arc.timestampOf.mockReturnValue(BigInt(Math.floor(Date.now() / 1000) - 11 * 60));
    iris.findMessage.mockResolvedValue(attested());
    await sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris);
    expect(onlySent(base).functionName).toBe("receiveMessage");
  });

  it("won't deliver again while a delivery from the wallet is still pending", async () => {
    base.nativeBalance = FUNDED;
    base.nonces.pending = base.nonces.latest + 1;
    iris.findMessage.mockResolvedValue(attested({ forwarded: false }));
    await expect(sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris)).rejects.toThrow(
      "still pending on Base Sepolia, and it may be this delivery",
    );
    expect(base.sent).toHaveLength(0);
  });

  it("says what gas is needed when the wallet can't pay to deliver", async () => {
    iris.findMessage.mockResolvedValue(attested({ forwarded: true, forwardState: "FAILED" }));
    await expect(sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris)).rejects.toThrow(
      /Delivering needs .* ETH on Base Sepolia for gas/,
    );
    expect(base.sent).toHaveLength(0);
  });
});

describe("continueSetup", () => {
  // Where a held step sits: by chain and step, as localStorage keeps them.
  function heldKey(chainId: ChainId, step: number) {
    return `${chainId}:${step}`;
  }

  // Stands in for localStorage: steps sent but not yet saved, by chain and step.
  function memoryUnsaved(held: Partial<Record<string, Hash>>) {
    const steps = { ...held };
    return {
      steps,
      findUnsaved: (_assetId: string, chainId: ChainId, step: number) => steps[heldKey(chainId, step)] ?? null,
      rememberUnsaved: (_assetId: string, chainId: ChainId, step: number, hash: Hash) => {
        steps[heldKey(chainId, step)] = hash;
      },
      forgetUnsaved: (_assetId: string, chainId: ChainId, step: number) => {
        delete steps[heldKey(chainId, step)];
      },
    };
  }

  // Stands in for Supabase: the asset and its saved steps on each chain, in memory.
  function records(asset: SavedAsset, held: Partial<Record<string, Hash>> = {}) {
    let current = asset;
    function setOn(chainId: ChainId, transactions: Hash[], sent: ChainSetup["sent"]) {
      current = { ...current, setups: { ...current.setups, [chainId]: { transactions, sent } } };
    }
    const saveSent = vi.fn(async (_assetId: string, chainId: ChainId, _step: number, hash: Hash) => {
      setOn(chainId, setupOn(current, chainId).transactions, { transactionHash: hash, state: "pending" });
    });
    const saveProgress = vi.fn(
      async (
        _assetId: string,
        chainId: ChainId,
        _step: number,
        state: SetupStepState,
        hash: Hash,
        tokenAddress: Address | null,
      ) => {
        const { transactions } = setupOn(current, chainId);
        if (state !== "confirmed") {
          setOn(chainId, transactions, { transactionHash: hash, state });
          return;
        }
        setOn(chainId, [...transactions, hash], null);
        if (tokenAddress) current = { ...current, deployments: [...current.deployments, { chainId, tokenAddress }] };
      },
    );
    return {
      current: () => current,
      fetchAsset: vi.fn(async () => current),
      saveSent,
      saveProgress,
      ...memoryUnsaved(held),
    };
  }

  const DEPLOYED_EVENT = getAbiItem({ abi: crossChainTokenServiceAbi, name: "CrossChainTokenDeployed" });
  const STARTED_EVENT = getAbiItem({ abi: crossChainTokenServiceAbi, name: "CrossChainTokenDeploymentStarted" });

  // The token ID topic first, after the event's own, as Arc's logs serve them.
  function tokenTopics(event: typeof DEPLOYED_EVENT | typeof STARTED_EVENT, tokenId: Hex = CROSS_CHAIN_ID): Hex[] {
    return [toEventSelector(event), tokenId];
  }

  // Arc's deploy of this token, logged by the service.
  function deployedLog(transactionHash: Hash, tokenId?: Hex): FakeLog {
    const data = encodeAbiParameters(DEPLOYED_EVENT.inputs.slice(1), [TOKEN, "Meme", "MEME", 6]);
    return { transactionHash, topics: tokenTopics(DEPLOYED_EVENT, tokenId), data };
  }

  // A remote deploy of this token sent from Arc, logged by the service.
  function startedLog(transactionHash: Hash, destinationDomain = BASE_SEPOLIA.cctpDomain): FakeLog {
    const data = encodeAbiParameters(STARTED_EVENT.inputs.slice(1), [
      destinationDomain,
      "Meme",
      "MEME",
      6,
      deploymentParams(makeAsset(), BASE_SEPOLIA),
    ]);
    return { transactionHash, topics: tokenTopics(STARTED_EVENT), data };
  }

  function run(store: ReturnType<typeof records>, chain: Chain = ARC_TESTNET) {
    return continueSetup("asset", chain, chains.wagmiConfig, store, iris, { pollIntervalMs: 0 });
  }

  const ASSET_ID = makeAsset().id;

  it("launches on Arc in one step, saved as sent and then confirmed with the token", async () => {
    const store = records(makeAsset());
    await run(store);
    expect(store.saveSent.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([[ARC_TESTNET.id, 0, SENT_HASH]]);
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", SENT_HASH, TOKEN);
    expect(onlySent().functionName).toBe("deployCrossChainToken");
  });

  it("saves the deploy as pending the moment it's sent, before it lands", async () => {
    arc.receipt.error = new Error("fetch failed");
    const store = records(makeAsset());
    // viem keeps retrying a failed lookup for several seconds before it gives up.
    vi.useFakeTimers();
    const waiting = expect(run(store)).rejects.toThrow("fetch failed");
    await vi.runAllTimersAsync();
    await waiting;
    expect(store.saveSent).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, SENT_HASH);
    expect(store.saveProgress).not.toHaveBeenCalled();
  });

  it("waits for a deploy sent before a refresh instead of sending it again", async () => {
    answerSetupReads(arc, { deployed: () => true });
    const store = records(makeAsset({ ...NOT_DEPLOYED, setups: setupsOn(ARC_TESTNET, [], { transactionHash: DEPLOY_HASH, state: "pending" }) }));
    await run(store);
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", DEPLOY_HASH, TOKEN);
    expect(store.saveSent).not.toHaveBeenCalled();
    expect(arc.sent).toHaveLength(0);
  });

  it("saves the new hash of a deploy the wallet sped up", async () => {
    arc.replace.mockImplementation((sent: SentTransaction) => ({ hash: SPED_UP_HASH, to: sent.to ?? null, data: sent.data, value: BigInt(0) }));
    const store = records(makeAsset());
    await run(store);
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", SPED_UP_HASH, TOKEN);
  });

  it("recovers a deploy sped up before a reload even with another wallet transaction pending", async () => {
    arc.knows.mockImplementation((hash) => hash !== DEPLOY_HASH);
    arc.logs.mockReturnValue([deployedLog(SPED_UP_HASH)]);
    arc.nonces.pending = arc.nonces.latest + 1;
    answerSetupReads(arc, { deployed: () => true });
    const store = records(makeAsset({ ...NOT_DEPLOYED, setups: setupsOn(ARC_TESTNET, [], { transactionHash: DEPLOY_HASH, state: "pending" }) }));

    vi.useFakeTimers();
    const waiting = run(store);
    await vi.runAllTimersAsync();
    await waiting;

    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", SPED_UP_HASH, TOKEN);
    expect(arc.sent).toHaveLength(0);
  });

  it("offers a separate retry for a missing hash when no matching deployment or pending transaction exists", async () => {
    arc.knows.mockImplementation((hash) => hash !== DEPLOY_HASH);
    const store = records(makeAsset({ ...NOT_DEPLOYED, setups: setupsOn(ARC_TESTNET, [], { transactionHash: DEPLOY_HASH, state: "pending" }) }));

    vi.useFakeTimers();
    const waiting = expect(run(store)).rejects.toThrow("Check your wallet activity before using Resume setup to retry");
    await vi.runAllTimersAsync();
    await waiting;
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "reverted", DEPLOY_HASH, null);
    expect(arc.sent).toHaveLength(0);

    await run(store);
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", SENT_HASH, TOKEN);
    expect(arc.sent).toHaveLength(1);
  });

  it("keeps a missing hash pending when the wallet still has a pending transaction", async () => {
    arc.knows.mockImplementation((hash) => hash !== DEPLOY_HASH);
    arc.nonces.pending = arc.nonces.latest + 1;
    const store = records(makeAsset({ ...NOT_DEPLOYED, setups: setupsOn(ARC_TESTNET, [], { transactionHash: DEPLOY_HASH, state: "pending" }) }));

    vi.useFakeTimers();
    const waiting = expect(run(store)).rejects.toThrow("still pending on Arc Testnet");
    await vi.runAllTimersAsync();
    await waiting;

    expect(store.saveProgress).not.toHaveBeenCalled();
    expect(arc.sent).toHaveLength(0);
  });

  it("saves a deploy the wallet cancelled as reverted, and sends it again on resume", async () => {
    arc.replace.mockImplementation((sent: SentTransaction) => ({ hash: SPED_UP_HASH, to: sent.from, data: "0x", value: BigInt(0) }));
    answerSetupReads(arc, { deployed: () => false });
    const store = records(makeAsset());
    await expect(run(store)).rejects.toThrow("cancelled in the wallet");
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "reverted", SENT_HASH, null);

    arc.replace.mockReturnValue(null);
    arc.nextHash.mockReturnValue(RESENT_HASH);
    answerSetupReads(arc, { deployed: () => arc.sent.length > 1 });
    await run(store);
    expect(store.saveProgress.mock.calls.slice(1).map((call) => [call[3], call[4]])).toEqual([
      ["pending", RESENT_HASH],
      ["confirmed", RESENT_HASH],
    ]);
    expect(store.saveSent).toHaveBeenCalledTimes(1);
  });

  it("saves a deploy that reverted onchain as reverted, and stops", async () => {
    arc.receipt.status = "reverted";
    const store = records(makeAsset());
    await expect(run(store)).rejects.toThrow("reverted");
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "reverted", SENT_HASH, null);
  });

  it("holds a sent deploy until it's saved, so a resume saves it instead of sending it again", async () => {
    const store = records(makeAsset());
    store.saveSent.mockRejectedValueOnce(new Error("offline"));
    await expect(run(store)).rejects.toThrow("offline");
    expect(store.steps[heldKey(ARC_TESTNET.id, 0)]).toBe(SENT_HASH);

    await run(store);
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", SENT_HASH, TOKEN);
    expect(store.steps[heldKey(ARC_TESTNET.id, 0)]).toBeUndefined();
    expect(arc.sent).toHaveLength(1);
  });

  it("saves a deploy that landed but wasn't saved, from the service's event since the asset was saved", async () => {
    answerSetupReads(arc, { deployed: () => true });
    // Ten seconds a block, from 1,000 seconds before the asset was saved. The skew margin is 600.
    const savedAt = BigInt(makeAsset().createdAt.getTime() / 1000);
    arc.timestampOf.mockImplementation((block) => savedAt - BigInt(1000) + block * BigInt(10));
    arc.logs.mockReturnValue([deployedLog(DEPLOY_HASH)]);
    const store = records(makeAsset());
    await run(store);
    expect(arc.sent).toHaveLength(0);
    expect(arc.logs).toHaveBeenCalledWith(expect.objectContaining({ address: CROSS_CHAIN_TOKEN_SERVICE, fromBlock: BigInt(40) }));
    expect(store.saveSent).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, DEPLOY_HASH);
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, ARC_TESTNET.id, 0, "confirmed", DEPLOY_HASH, TOKEN);
  });

  it("ignores another token's event served by an RPC that skipped the filter", async () => {
    answerSetupReads(arc, { deployed: () => true });
    arc.logs.mockReturnValue([deployedLog(DEPLOY_HASH, `0x${"99".repeat(32)}`)]);
    await expect(run(records(makeAsset()))).rejects.toThrow("couldn't find its transaction");
  });

  it("refuses to send a step while a transaction from the wallet is still pending", async () => {
    arc.nonces.pending = arc.nonces.latest + 1;
    const store = records(makeAsset());
    await expect(run(store)).rejects.toThrow("still pending on Arc Testnet");
    expect(arc.sent).toHaveLength(0);
  });

  it("stops with a clear message when a landed step's transaction can't be found", async () => {
    answerSetupReads(arc, { deployed: () => true });
    const store = records(makeAsset());
    await expect(run(store)).rejects.toThrow("couldn't find its transaction");
    expect(store.saveSent).not.toHaveBeenCalled();
  });

  it.each([true, false])("enables another network with the Arc launch receipt available: %s", async (hasLaunchReceipt) => {
    if (!hasLaunchReceipt) {
      arc.knows.mockImplementation((hash) => hash !== DEPLOY_HASH);
      const savedAt = BigInt(makeAsset().createdAt.getTime() / 1000);
      arc.timestampOf.mockImplementation((block) => savedAt - BigInt(1000) + block * BigInt(10));
    }
    let delivered = false;
    answerSetupReads(base, { deployed: () => delivered, delivered: () => delivered });
    iris.findMessage.mockImplementation(async () => {
      delivered = true;
      return attested({ forwardHash: FORWARD_HASH, forwardState: "COMPLETE" });
    });
    const store = records(makeAsset(ARC_ENABLED));
    await run(store, BASE_SEPOLIA);
    expect(arc.logs).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: BigInt(hasLaunchReceipt ? 100 : 40) }));
    expect(onlySent().functionName).toBe("deployRemoteCrossChainToken");
    expect(base.sent).toHaveLength(0);
    expect(store.saveSent.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
      [BASE_SEPOLIA.id, 0, SENT_HASH],
      [BASE_SEPOLIA.id, 1, FORWARD_HASH],
    ]);
    expect(store.saveProgress.mock.calls.map((call) => [call[1], call[2], call[3], call[5]])).toEqual([
      [BASE_SEPOLIA.id, 0, "confirmed", null],
      [BASE_SEPOLIA.id, 1, "confirmed", TOKEN],
    ]);
    expect(setupOn(store.current(), ARC_TESTNET.id)).toEqual(setupOn(makeAsset(ARC_ENABLED), ARC_TESTNET.id));
  });

  it("tracks the replacement hash of a remote request instead of paying Circle again", async () => {
    arc.knows.mockImplementation((hash) => hash !== REMOTE_DEPLOY_HASH);
    arc.logs.mockReturnValue([startedLog(SPED_UP_HASH)]);
    answerSetupReads(base, { deployed: () => true, delivered: () => true });
    const store = records(makeAsset({
      ...ARC_ENABLED,
      setups: { ...ARC_ENABLED.setups, ...setupsOn(BASE_SEPOLIA, [], { transactionHash: REMOTE_DEPLOY_HASH, state: "pending" }) },
    }));

    vi.useFakeTimers();
    const waiting = run(store, BASE_SEPOLIA);
    await vi.runAllTimersAsync();
    await waiting;

    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, BASE_SEPOLIA.id, 0, "confirmed", SPED_UP_HASH, null);
    expect(iris.findMessage).toHaveBeenCalledWith({ source: ARC_TESTNET, destination: BASE_SEPOLIA }, SPED_UP_HASH);
    expect(iris.quoteDeployment).not.toHaveBeenCalled();
    expect(arc.sent).toHaveLength(0);
  });

  it("uses the remote deployment event for the forwarding window when Arc has pruned its receipt", async () => {
    arc.knows.mockImplementation((hash) => hash !== REMOTE_DEPLOY_HASH);
    arc.logs.mockReturnValue([startedLog(REMOTE_DEPLOY_HASH)]);
    arc.timestampOf.mockReturnValue(BigInt(Math.floor(Date.now() / 1000) - 11 * 60));
    iris.findMessage.mockResolvedValue(attested());
    base.nativeBalance = FUNDED;

    await sendSetupStep(makeAsset(BASE_SENT), BASE_SEPOLIA, 1, chains.wagmiConfig, iris);

    expect(onlySent(base).functionName).toBe("receiveMessage");
    expect(arc.sent).toHaveLength(0);
  });

  it("refuses to enable another network before Arc is enabled, before any signature", async () => {
    const store = records(makeAsset());
    await expect(run(store, BASE_SEPOLIA)).rejects.toThrow("Finish setting MEME up on Arc Testnet");
    expect(walletFor).not.toHaveBeenCalled();
    expect(arc.sent).toHaveLength(0);
    expect(store.saveSent).not.toHaveBeenCalled();
  });

  it("saves a remote deploy that landed unsaved from its event on Arc, so Circle's fee is never paid twice", async () => {
    // Arc's deploy landed at block 100, which bounds the search.
    arc.logs.mockReturnValue([startedLog(REMOTE_DEPLOY_HASH)]);
    iris.findMessage.mockRejectedValue(new Error("stop"));
    const store = records(makeAsset(ARC_ENABLED));
    await expect(run(store, BASE_SEPOLIA)).rejects.toThrow("stop");
    expect(arc.sent).toHaveLength(0);
    expect(iris.quoteDeployment).not.toHaveBeenCalled();
    expect(arc.logs).toHaveBeenCalledWith(expect.objectContaining({ address: CROSS_CHAIN_TOKEN_SERVICE, fromBlock: BigInt(100) }));
    expect(store.saveProgress).toHaveBeenCalledWith(ASSET_ID, BASE_SEPOLIA.id, 0, "confirmed", REMOTE_DEPLOY_HASH, null);
  });

  it("doesn't take a remote deploy to another network for this one's", async () => {
    arc.logs.mockReturnValue([startedLog(REMOTE_DEPLOY_HASH, 3)]);
    iris.findMessage.mockRejectedValue(new Error("stop"));
    const store = records(makeAsset(ARC_ENABLED));
    await expect(run(store, BASE_SEPOLIA)).rejects.toThrow("stop");
    expect(onlySent().functionName).toBe("deployRemoteCrossChainToken");
    expect(store.saveSent).toHaveBeenCalledWith(ASSET_ID, BASE_SEPOLIA.id, 0, SENT_HASH);
  });

  it("saves Circle's delivery when the wallet's own delivery reverted because Circle's landed first", async () => {
    const held = `0x${"9d".repeat(32)}` satisfies Hash;
    base.statusOf.mockImplementation((hash) => (hash === held ? "reverted" : "success"));
    answerSetupReads(base, { deployed: () => true, delivered: () => true });
    const store = records(makeAsset({
      ...BASE_SENT,
      setups: { ...BASE_SENT.setups, ...setupsOn(BASE_SEPOLIA, [REMOTE_DEPLOY_HASH], { transactionHash: held, state: "pending" }) },
    }));
    await run(store, BASE_SEPOLIA);
    expect(store.saveProgress.mock.calls.map((call) => [call[2], call[3], call[4]])).toEqual([
      [1, "reverted", held],
      [1, "pending", FORWARD_HASH],
      [1, "confirmed", FORWARD_HASH],
    ]);
    expect(base.sent).toHaveLength(0);
  });

  it("holds each network's sent step apart, so Arc's held step is never taken for Base's", async () => {
    arc.nextHash.mockReturnValue(RESENT_HASH);
    const store = records(makeAsset(ARC_ENABLED), { [heldKey(ARC_TESTNET.id, 0)]: DEPLOY_HASH });
    store.saveSent.mockRejectedValueOnce(new Error("offline"));
    await expect(run(store, BASE_SEPOLIA)).rejects.toThrow("offline");
    expect(arc.sent).toHaveLength(1);
    expect(store.steps[heldKey(BASE_SEPOLIA.id, 0)]).toBe(RESENT_HASH);
    expect(store.steps[heldKey(ARC_TESTNET.id, 0)]).toBe(DEPLOY_HASH);
  });
});

describe("estimateLaunchCost", () => {
  it("prices Arc's deploy by its estimate at the max fee", async () => {
    arc.gas = BigInt(1_100_000);
    arc.tip = BigInt(20_000_000_000);
    await expect(estimateLaunchCost(ISSUER, COMMUNITY, chains.wagmiConfig)).resolves.toBe(BigInt(1_100_000) * BigInt(20_000_000_000));
  });
});

describe("estimateNetworkCost", () => {
  it.each([true, false])("returns the Arc cost and whether the quote includes forwarding: %s", async (forwarded) => {
    arc.tip = BigInt(20_000_000_000);
    base.tip = BigInt(999);
    iris.quoteDeployment.mockResolvedValueOnce({ ...QUOTE, forwarded });
    await expect(estimateNetworkCost(makeAsset(ARC_ENABLED), BASE_SEPOLIA, chains.wagmiConfig, iris)).resolves.toEqual({
      total: FEE + DEPLOY_REMOTE_GAS * BigInt(20_000_000_000),
      forwarded,
    });
  });
});
