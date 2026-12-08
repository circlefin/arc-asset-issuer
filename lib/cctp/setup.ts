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

// Deploys a token with CCTP's native token deployment, one step per setupStepsOn(chain). Arc's
// token comes from deployCrossChainToken. Every other network's comes from Arc: the issuer sends
// deployRemoteCrossChainToken, paid in Arc's USDC, and Circle delivers it. A step is held in the
// browser the moment it's sent, then saved as pending, and a step that landed with no record is
// found onchain, so no step is sent, or paid for, twice.

import {
  getAbiItem,
  isAddressEqual,
  TransactionNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import type { Config } from "wagmi";
import {
  findDeployment,
  isChainEnabled,
  setupOn,
  setupStepsOn,
  type AssetConfig,
  type SavedAsset,
  type SetupStep,
  type SetupStepState,
} from "@/lib/assets";
import { ARC_TESTNET, type Chain, type ChainId } from "@/lib/chains";
import { formatTokenAmount } from "@/lib/format";
import { crossChainTokenServiceAbi } from "./abis";
import { blockAtOrBefore, findInWindows } from "./blocks";
import {
  CROSS_CHAIN_TOKEN_SERVICE,
  DEFAULT_RATE_LIMIT_WHOLE_TOKENS,
  NATIVE_CROSSCHAIN_TOKEN,
  NO_TRANSFER_CAP,
} from "./config";
import {
  CLOCK_SKEW_SECONDS,
  confirmedForward,
  findDelivery,
  findReceipt,
  FORWARD_TIMEOUT_MS,
  isForwarding,
  isNonceUsed,
  POLL_INTERVAL_MS,
  sendDelivery,
  sleep,
  waitForAttestation,
  type AttestedMessage,
} from "./delivery";
import { newSalt, packAddress } from "./encoding";
import { DEPLOY_REMOTE_GAS } from "./gas";
import type { createIris } from "./iris";
import { findTokenManager, readRegisteredToken } from "./service";
import { checkNothingPending, publicFor, ReplacedError, waitForSent, walletFor } from "./wallet";

export type SetupRecords = {
  fetchAsset: (assetId: string) => Promise<SavedAsset | null>;
  saveSent: (assetId: string, chainId: ChainId, step: number, transactionHash: Hash) => Promise<void>;
  saveProgress: (
    assetId: string,
    chainId: ChainId,
    step: number,
    state: SetupStepState,
    transactionHash: Hash,
    tokenAddress: Address | null,
  ) => Promise<void>;
  // Hold a sent step until it's saved, in storage that outlives a reload.
  findUnsaved: (assetId: string, chainId: ChainId, step: number) => Hash | null;
  rememberUnsaved: (assetId: string, chainId: ChainId, step: number, transactionHash: Hash) => void;
  forgetUnsaved: (assetId: string, chainId: ChainId, step: number) => void;
};

// A remote deploy is quoted by Iris, and its delivery tracked there.
export type SetupIris = Pick<ReturnType<typeof createIris>, "quoteDeployment" | "findMessage">;

export type SetupOptions = {
  allowManualDelivery?: boolean;
  forwardTimeoutMs?: number;
  pollIntervalMs?: number;
};

// The CCTP token ID. The same issuer and salt give the same ID on every chain.
export async function computeCrossChainId(client: PublicClient, issuer: Address, salt: Hex) {
  const deploySalt = await client.readContract({
    address: CROSS_CHAIN_TOKEN_SERVICE,
    abi: crossChainTokenServiceAbi,
    functionName: "customTokenDeploySalt",
    args: [issuer, salt],
  });
  return client.readContract({
    address: CROSS_CHAIN_TOKEN_SERVICE,
    abi: crossChainTokenServiceAbi,
    functionName: "crossChainTokenId",
    args: [issuer, deploySalt],
  });
}

// Who runs the token on the chain, and its transfer limits. The issuer owns and operates every
// TokenManager, so it can change the limits. On Arc the issuer also owns the token and is its
// minter. Elsewhere the token has no owner and no minter but its TokenManager, and an ownerless
// token can never be given an owner, so new supply only ever comes from Arc.
export function deploymentParams(asset: Pick<SavedAsset, "issuer" | "decimals">, chain: Chain) {
  const issuer = packAddress(asset.issuer);
  const home = chain.id === ARC_TESTNET.id;
  const nobody: Hex = "0x";
  return {
    tokenManagerType: NATIVE_CROSSCHAIN_TOKEN,
    tokenManagerOwner: issuer,
    tokenManagerOperator: issuer,
    tokenOwner: home ? issuer : nobody,
    tokenMinter: home ? issuer : nobody,
    tokenManagerSettings: {
      rateLimit: DEFAULT_RATE_LIMIT_WHOLE_TOKENS * BigInt(10) ** BigInt(asset.decimals),
      maxTransferAmount: NO_TRANSFER_CAP,
    },
  };
}

// The deploy on Arc. It costs only gas: there's no message to pay Circle for.
function deployCall(asset: Pick<SavedAsset, "issuer" | "salt"> & AssetConfig) {
  return {
    address: CROSS_CHAIN_TOKEN_SERVICE,
    abi: crossChainTokenServiceAbi,
    functionName: "deployCrossChainToken",
    args: [asset.salt, asset.name, asset.symbol, asset.decimals, deploymentParams(asset, ARC_TESTNET)],
  } as const;
}

export function tokenOn(asset: SavedAsset, chain: Chain) {
  const deployment = findDeployment(asset, chain.id);
  if (!deployment) throw new Error(`${asset.symbol} isn't deployed on ${chain.name} yet`);
  return deployment.tokenAddress;
}

// Checks the cross-chain ID resolves to this token, so CCTP never moves another one.
export async function tokenManagerOn(client: PublicClient, asset: SavedAsset, chain: Chain) {
  const tokenManager = await findTokenManager(client, asset.crossChainId);
  if (!tokenManager) throw new Error(`${asset.symbol} isn't deployed with CCTP on ${chain.name} yet`);
  const registered = await readRegisteredToken(client, asset.crossChainId);
  if (!isAddressEqual(registered, tokenOn(asset, chain))) {
    throw new Error(`${asset.symbol}'s cross-chain ID is registered to another token on ${chain.name}: ${registered}`);
  }
  return tokenManager;
}

// Tokens only move through Arc, and every other network's token is deployed from there, so
// every other network waits for Arc to be set up.
function checkCanSetUp(asset: SavedAsset, chain: Chain) {
  if (chain.id !== ARC_TESTNET.id && !isChainEnabled(asset, ARC_TESTNET.id)) {
    throw new Error(`Finish setting ${asset.symbol} up on ${ARC_TESTNET.name} before enabling ${chain.name}`);
  }
}

// The cross-chain ID comes from the issuer's address, and the token's roles go to the issuer.
// Another account would deploy a different token.
async function issuerWallet(asset: SavedAsset, network: Chain, wagmiConfig: Config) {
  const wallet = await walletFor(wagmiConfig, network);
  if (!isAddressEqual(wallet.account.address, asset.issuer)) {
    throw new Error(`Switch your wallet to the issuer account ${asset.issuer} to continue setup`);
  }
  return wallet;
}

// The remote deploy sent for the chain, the first of its steps.
function remoteDeployOf(asset: SavedAsset, chain: Chain) {
  const sent = setupOn(asset, chain.id).transactions[0];
  if (!sent) throw new Error(`${asset.symbol}'s deployment to ${chain.name} hasn't been sent yet`);
  return sent;
}

// The remote deploy's fee and Arc's gas for it, both in Arc's USDC, at today's max fee.
async function remoteDeployCost(asset: SavedAsset, chain: Chain, wagmiConfig: Config, iris: SetupIris) {
  const client = publicFor(wagmiConfig, ARC_TESTNET);
  const [quote, fees] = await Promise.all([
    iris.quoteDeployment({ crossChainId: asset.crossChainId, source: ARC_TESTNET, destination: chain }),
    client.estimateFeesPerGas(),
  ]);
  return { quote, total: quote.feeTotal + DEPLOY_REMOTE_GAS * fees.maxFeePerGas };
}

async function sendRemoteDeploy(asset: SavedAsset, chain: Chain, wagmiConfig: Config, iris: SetupIris, options: SetupOptions) {
  const client = publicFor(wagmiConfig, ARC_TESTNET);
  const wallet = await issuerWallet(asset, ARC_TESTNET, wagmiConfig);
  // Quoted right before sending, since a quote expires within minutes.
  const [{ quote, total }, balance] = await Promise.all([
    remoteDeployCost(asset, chain, wagmiConfig, iris),
    client.getBalance({ address: asset.issuer }),
  ]);
  if (!quote.forwarded && !options.allowManualDelivery) {
    throw new Error(
      `Circle can't forward this deployment. You'll need ${chain.gasSymbol} on ${chain.name} to deliver it. ` +
        "Review the quote before continuing with manual delivery.",
    );
  }
  if (balance < total) {
    const { gasDecimals, gasSymbol, faucetUrl } = ARC_TESTNET;
    throw new Error(
      `Deploying on ${chain.name} needs ${formatTokenAmount(total, gasDecimals)} ${gasSymbol} on ${ARC_TESTNET.name} ` +
        `for Circle's fee and gas, and your wallet holds ${formatTokenAmount(balance, gasDecimals)}. Get ${gasSymbol} at ${faucetUrl}.`,
    );
  }
  const { request } = await client.simulateContract({
    account: wallet.account,
    address: CROSS_CHAIN_TOKEN_SERVICE,
    abi: crossChainTokenServiceAbi,
    functionName: "deployRemoteCrossChainToken",
    args: [
      asset.salt,
      chain.cctpDomain,
      // The protocol doesn't check these match Arc's, so they're the asset's own.
      asset.name,
      asset.symbol,
      asset.decimals,
      deploymentParams(asset, chain),
      { signedQuote: quote.signedQuote, refundAddress: asset.issuer },
    ],
    value: quote.feeTotal,
  });
  return wallet.writeContract(request);
}

// The transaction that delivered the remote deploy, from Circle's forwarder or the wallet. Null
// when it isn't found yet. A read that fails throws.
async function findDeliveryOf(asset: SavedAsset, chain: Chain, attested: AttestedMessage, wagmiConfig: Config) {
  const forwarded = await confirmedForward(publicFor(wagmiConfig, chain), attested);
  if (forwarded) return forwarded;
  const block = await remoteDeployBlock(publicFor(wagmiConfig, ARC_TESTNET), asset, chain);
  return findDelivery({ source: ARC_TESTNET, destination: chain }, attested.nonce, block, wagmiConfig);
}

// Waits for Circle to deliver the remote deploy, and returns the transaction that did. Past the
// forward timeout, or when Circle can't forward it, the wallet sends the receiveMessage instead,
// paid in the chain's gas token. A delivery that already reverted is sent again without waiting.
// The timeout runs from the remote deploy's block, so a resume after a refused delivery doesn't
// wait for Circle all over again.
async function deliverRemoteDeploy(
  asset: SavedAsset,
  chain: Chain,
  wagmiConfig: Config,
  iris: SetupIris,
  options: SetupOptions,
): Promise<Hash> {
  const route = { source: ARC_TESTNET, destination: chain };
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const forwardTimeoutMs = options.forwardTimeoutMs ?? FORWARD_TIMEOUT_MS;
  const destinationClient = publicFor(wagmiConfig, chain);
  const sentHash = remoteDeployOf(asset, chain);
  const retrying = setupOn(asset, chain.id).sent !== null;

  let message = await waitForAttestation(iris, route, sentHash, pollIntervalMs);
  let sentAtMs: number | undefined;
  for (;;) {
    if (await isNonceUsed(destinationClient, message.nonce)) {
      const delivery = await findDeliveryOf(asset, chain, message, wagmiConfig);
      if (!delivery) {
        throw new Error(`${asset.symbol} was deployed on ${chain.name}, but its transaction isn't found yet. Try again in a moment.`);
      }
      return delivery;
    }
    if (isForwarding(message) && !retrying) {
      if (sentAtMs === undefined) {
        const arcClient = publicFor(wagmiConfig, ARC_TESTNET);
        const blockNumber = await remoteDeployBlock(arcClient, asset, chain);
        sentAtMs = Number((await arcClient.getBlock({ blockNumber })).timestamp) * 1000;
      }
      if (Date.now() - sentAtMs < forwardTimeoutMs) {
        await sleep(pollIntervalMs);
        message = await waitForAttestation(iris, route, sentHash, pollIntervalMs);
        continue;
      }
    }
    // Null when Circle delivered it meanwhile, which the next pass finds.
    const sent = await sendDelivery(route, message, wagmiConfig);
    if (sent) return sent;
  }
}

// Sends one step, or for a delivery waits on Circle's, and returns its hash without waiting for
// it to land.
export async function sendSetupStep(
  asset: SavedAsset,
  chain: Chain,
  stepIndex: number,
  wagmiConfig: Config,
  iris: SetupIris,
  options: SetupOptions = {},
): Promise<Hash> {
  checkCanSetUp(asset, chain);
  const step = setupStepsOn(chain)[stepIndex];
  if (step.kind === "deliver") return deliverRemoteDeploy(asset, chain, wagmiConfig, iris, options);
  if (step.kind === "deploy-remote") return sendRemoteDeploy(asset, chain, wagmiConfig, iris, options);
  const wallet = await issuerWallet(asset, ARC_TESTNET, wagmiConfig);
  const { request } = await publicFor(wagmiConfig, ARC_TESTNET).simulateContract({
    account: wallet.account,
    ...deployCall(asset),
  });
  return wallet.writeContract(request);
}

const DEPLOYED_EVENT = getAbiItem({ abi: crossChainTokenServiceAbi, name: "CrossChainTokenDeployed" });
const DEPLOYMENT_STARTED_EVENT = getAbiItem({ abi: crossChainTokenServiceAbi, name: "CrossChainTokenDeploymentStarted" });

// Not trusting the RPC to have applied the filter: the contract and token ID are checked too, so
// another token's event is never taken for this one's.
function isTokenLog(asset: SavedAsset, log: { removed: boolean; address: Address; args: { tokenId?: Hex } }) {
  return (
    !log.removed &&
    isAddressEqual(log.address, CROSS_CHAIN_TOKEN_SERVICE) &&
    log.args.tokenId?.toLowerCase() === asset.crossChainId.toLowerCase()
  );
}

// The deploy on Arc, from the block on.
function findDeployEvent(client: PublicClient, asset: SavedAsset, fromBlock: bigint) {
  return findInWindows(client, ARC_TESTNET, fromBlock, async (from, to) => {
    const logs = await client.getLogs({
      address: CROSS_CHAIN_TOKEN_SERVICE,
      event: DEPLOYED_EVENT,
      args: { tokenId: asset.crossChainId },
      fromBlock: from,
      toBlock: to,
    });
    return logs.filter((log) => isTokenLog(asset, log)).map((log) => log.transactionHash);
  });
}

// The remote deploy to the chain, sent on Arc from the block on.
function findRemoteDeployEvent(client: PublicClient, asset: SavedAsset, chain: Chain, fromBlock: bigint, hash?: Hash) {
  return findInWindows(client, ARC_TESTNET, fromBlock, async (from, to) => {
    const logs = await client.getLogs({
      address: CROSS_CHAIN_TOKEN_SERVICE,
      event: DEPLOYMENT_STARTED_EVENT,
      args: { tokenId: asset.crossChainId },
      fromBlock: from,
      toBlock: to,
    });
    return logs.filter(
      (log) => isTokenLog(asset, log) && log.args.destinationDomain === chain.cctpDomain &&
        (hash === undefined || log.transactionHash.toLowerCase() === hash.toLowerCase()),
    );
  });
}

// The block on Arc from when the asset was saved, less the skew margin. Its deploy came after.
async function savedBlock(client: PublicClient, asset: SavedAsset) {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const savedAt = BigInt(Math.floor(asset.createdAt.getTime() / 1000)) - CLOCK_SKEW_SECONDS;
  return blockAtOrBefore(savedAt, latest, async (blockNumber) => (await client.getBlock({ blockNumber })).timestamp);
}

// Some Arc RPCs keep old logs after the transaction receipt is no longer available. The asset
// was saved before the launch, so its creation block is still a safe start for the log search.
async function launchSearchBlock(client: PublicClient, asset: SavedAsset) {
  const receipt = await findReceipt(client, setupOn(asset, ARC_TESTNET.id).transactions[0]);
  return receipt?.blockNumber ?? savedBlock(client, asset);
}

async function remoteDeployBlock(client: PublicClient, asset: SavedAsset, chain: Chain) {
  const hash = remoteDeployOf(asset, chain);
  const receipt = await findReceipt(client, hash);
  if (receipt) return receipt.blockNumber;
  const event = await findRemoteDeployEvent(client, asset, chain, await launchSearchBlock(client, asset), hash);
  if (!event) throw new Error(`Couldn't find ${asset.symbol}'s remote deployment to ${chain.name} on Arc. Try again in a moment.`);
  return event.blockNumber;
}

function notFoundError(step: SetupStep) {
  return new Error(
    `${step.label} on ${step.network.name} is done onchain, but we couldn't find its transaction to save. Try again in a minute.`,
  );
}

// The transaction of a step that landed onchain, even if its original hash was never saved or
// changed. Null when no evidence of it has landed yet.
async function findLandedStep(asset: SavedAsset, step: SetupStep, wagmiConfig: Config, iris: SetupIris) {
  const deployed = (await findTokenManager(publicFor(wagmiConfig, step.chain), asset.crossChainId)) !== null;
  if (step.kind === "deliver") {
    if (!deployed) return null;
    const found = await iris.findMessage({ source: ARC_TESTNET, destination: step.chain }, remoteDeployOf(asset, step.chain));
    const delivery = found.state === "attested" ? await findDeliveryOf(asset, step.chain, found, wagmiConfig) : null;
    if (!delivery) throw notFoundError(step);
    return delivery;
  }
  const client = publicFor(wagmiConfig, ARC_TESTNET);
  if (step.kind === "deploy") {
    if (!deployed) return null;
    const deploy = await findDeployEvent(client, asset, await savedBlock(client, asset));
    if (!deploy) throw notFoundError(step);
    return deploy;
  }
  // A remote deploy leaves nothing on Arc but its event, and it may not be delivered yet.
  const sent = await findRemoteDeployEvent(client, asset, step.chain, await launchSearchBlock(client, asset));
  if (!sent && deployed) throw notFoundError(step);
  return sent?.transactionHash ?? null;
}

// The token's address on the chain, once its last step has landed.
async function deployedToken(asset: SavedAsset, chain: Chain, wagmiConfig: Config) {
  const client = publicFor(wagmiConfig, chain);
  if (!(await findTokenManager(client, asset.crossChainId))) {
    throw new Error(`${asset.symbol}'s deploy on ${chain.name} landed, but CCTP doesn't know the token there yet. Try again in a minute.`);
  }
  return readRegisteredToken(client, asset.crossChainId);
}

// Waits for a sent step to land, and saves how it ended. A step that didn't happen is saved as
// reverted, so it can be sent again.
async function finishSetupStep(
  asset: SavedAsset,
  chain: Chain,
  stepIndex: number,
  transactionHash: Hash,
  wagmiConfig: Config,
  records: SetupRecords,
  iris: SetupIris,
) {
  const steps = setupStepsOn(chain);
  const step = steps[stepIndex];
  const client = publicFor(wagmiConfig, step.network);
  let receipt: TransactionReceipt | null;
  try {
    receipt = await waitForSent(client, transactionHash);
  } catch (error) {
    if (error instanceof ReplacedError) {
      await records.saveProgress(asset.id, chain.id, stepIndex, "reverted", transactionHash, null);
      throw new Error(`${error.message} You can try ${step.label} again.`, { cause: error });
    }
    if (!(error instanceof WaitForTransactionReceiptTimeoutError)) throw error;
    receipt = null;
  }
  if (receipt && receipt.status !== "success") {
    await records.saveProgress(asset.id, chain.id, stepIndex, "reverted", receipt.transactionHash, null);
    // The wallet's delivery reverts when Circle's landed first. The next pass saves Circle's.
    if (step.kind === "deliver" && (await findTokenManager(publicFor(wagmiConfig, chain), asset.crossChainId))) return;
    throw new Error(`${step.label} on ${step.network.name} reverted, so you can try again.`);
  }
  // A speed-up can land under another hash before a reload, leaving viem unable to find the old
  // transaction or its replacement. A matching deploy or delivery already proves it landed.
  const confirmedHash = receipt?.transactionHash ?? (await findLandedStep(asset, step, wagmiConfig, iris));
  if (!confirmedHash) {
    try {
      await client.getTransaction({ hash: transactionHash });
    } catch (error) {
      if (!(error instanceof TransactionNotFoundError)) throw error;
      await checkNothingPending(wagmiConfig, step.network, asset.issuer, "this setup step");
      await records.saveProgress(asset.id, chain.id, stepIndex, "reverted", transactionHash, null);
      throw new Error(
        `${step.label} was not found on ${step.network.name}. Check your wallet activity before using Resume setup to retry.`,
        { cause: error },
      );
    }
    throw new Error(`${step.label} is still waiting for confirmation on ${step.network.name}. Try again in a moment.`);
  }
  const tokenAddress = stepIndex === steps.length - 1 ? await deployedToken(asset, chain, wagmiConfig) : null;
  await records.saveProgress(asset.id, chain.id, stepIndex, "confirmed", confirmedHash, tokenAddress);
}

// A step sent before a reload cut off its save. Not the reverted one already saved, which a
// reload can leave behind after its save.
function unsavedStepOf(asset: SavedAsset, chain: Chain, stepIndex: number, records: SetupRecords) {
  const unsaved = records.findUnsaved(asset.id, chain.id, stepIndex);
  return unsaved === setupOn(asset, chain.id).sent?.transactionHash ? null : unsaved;
}

// Sends the next step, or finds it if it was sent unsaved, and saves it as sent. The step is
// held until it's saved, so a reload before the save can't send it again.
async function startSetupStep(
  asset: SavedAsset,
  chain: Chain,
  stepIndex: number,
  wagmiConfig: Config,
  records: SetupRecords,
  iris: SetupIris,
  options: SetupOptions,
) {
  const step = setupStepsOn(chain)[stepIndex];
  const unsaved = unsavedStepOf(asset, chain, stepIndex, records);
  if (!unsaved && step.kind !== "deliver") {
    // A pending transaction won't be in the logs yet, so check before looking for it or resending.
    await checkNothingPending(wagmiConfig, ARC_TESTNET, asset.issuer, "this setup step");
  }
  const transactionHash =
    unsaved ??
    (await findLandedStep(asset, step, wagmiConfig, iris)) ??
    (await sendSetupStep(asset, chain, stepIndex, wagmiConfig, iris, options));
  records.rememberUnsaved(asset.id, chain.id, stepIndex, transactionHash);
  // A reverted step did nothing, so it's sent again under a new transaction.
  if (setupOn(asset, chain.id).sent) {
    await records.saveProgress(asset.id, chain.id, stepIndex, "pending", transactionHash, null);
  } else {
    await records.saveSent(asset.id, chain.id, stepIndex, transactionHash);
  }
  records.forgetUnsaved(asset.id, chain.id, stepIndex);
  return transactionHash;
}

// Runs the chain's remaining setup steps in order. Each is saved the moment it's sent, so a
// refresh waits for that transaction instead of sending the step again. Safe to call again after
// any interruption.
export async function continueSetup(
  assetId: string,
  chain: Chain,
  wagmiConfig: Config,
  records: SetupRecords,
  iris: SetupIris,
  options: SetupOptions = {},
) {
  const steps = setupStepsOn(chain);
  for (;;) {
    const asset = await records.fetchAsset(assetId);
    if (!asset) throw new Error(`Asset ${assetId} wasn't found`);
    checkCanSetUp(asset, chain);
    const { transactions, sent } = setupOn(asset, chain.id);
    const stepIndex = transactions.length;
    if (stepIndex >= steps.length) return;

    const transactionHash =
      sent?.state === "pending"
        ? sent.transactionHash
        : await startSetupStep(asset, chain, stepIndex, wagmiConfig, records, iris, options);
    await finishSetupStep(asset, chain, stepIndex, transactionHash, wagmiConfig, records, iris);
  }
}

// What launching on Arc costs, in Arc's USDC, at today's max fee. Estimated with a fresh salt,
// since any salt the issuer hasn't used deploys the same way.
export async function estimateLaunchCost(issuer: Address, config: AssetConfig, wagmiConfig: Config): Promise<bigint> {
  const client = publicFor(wagmiConfig, ARC_TESTNET);
  const [gas, fees] = await Promise.all([
    client.estimateContractGas({ account: issuer, ...deployCall({ ...config, issuer, salt: newSalt() }) }),
    client.estimateFeesPerGas(),
  ]);
  return gas * fees.maxFeePerGas;
}

// The Arc fee and gas, and whether the quote includes Circle's delivery.
export async function estimateNetworkCost(asset: SavedAsset, chain: Chain, wagmiConfig: Config, iris: SetupIris) {
  const { total, quote } = await remoteDeployCost(asset, chain, wagmiConfig, iris);
  return { total, forwarded: quote.forwarded };
}
