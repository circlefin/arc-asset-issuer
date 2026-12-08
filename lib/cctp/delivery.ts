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

// Delivering a CCTP message on its destination: waiting for Iris to attest it, for Circle's
// forwarder to deliver it, or sending its receiveMessage from the wallet. Transfers and remote
// deploys both send one.

import {
  BaseError,
  ContractFunctionRevertedError,
  isAddressEqual,
  toHex,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import type { Config } from "wagmi";
import { formatTokenAmount } from "@/lib/format";
import { MESSAGE_RECEIVED_TOPIC, messageTransmitterAbi } from "./abis";
import { blockAtOrBefore, findInWindows } from "./blocks";
import { MESSAGE_TRANSMITTER } from "./config";
import type { createIris, FoundMessage } from "./iris";
import type { Route } from "./routes";
import { isRevert } from "./service";
import { checkNothingPending, publicFor, ReplacedError, waitForSent, walletFor } from "./wallet";

// The app's saved times come from Supabase's clock and blocks carry the chain's, so a search for a
// landed transaction starts this much earlier, in case the two disagree.
export const CLOCK_SKEW_SECONDS = BigInt(600);

// Iris checks every 5 seconds while it attests, slowing down to every 30 while it stays pending.
export const POLL_INTERVAL_MS = 5_000;
const POLL_BACKOFF = 1.5;
const MAX_POLL_INTERVAL_MS = 30_000;
// Circle's forwarder minted in about 16 seconds in the first testnet runs. After this, the sender delivers it.
export const FORWARD_TIMEOUT_MS = 10 * 60 * 1000;
// viem's own default. A sent transaction no node knows by then was dropped, or replaced before a reload.
export const RECEIPT_TIMEOUT_MS = 180_000;
// Iris's forward states. Circle's GET /v2/messages reference documents PENDING ("still pending")
// and COMPLETE ("the mint is observed on the destination chain"), and no list. Only COMPLETE is
// trusted without a receipt. CONFIRMED isn't documented for Iris, SENT is Circle's "in the
// mempool", and PENDING and any other state may not have minted, so they keep the receipt check.
// FAILED means Circle gave up. Seen in the testnet runs: SENT, CONFIRMED and
// COMPLETE, all on delivered transfers.
const FORWARD_COMPLETE = "COMPLETE";
const FORWARD_FAILED = "FAILED";

// Whether Iris says Circle's forward transaction has minted on the destination.
export function isForwardDelivered(forwardState: string | null) {
  return forwardState === FORWARD_COMPLETE;
}

export type AttestedMessage = Extract<FoundMessage, { state: "attested" }>;

// Circle delivers it, unless the route can't forward or Circle gave up. Otherwise the sender does.
export function isForwarding(message: Pick<AttestedMessage, "forwarded" | "forwardState">) {
  return message.forwarded && message.forwardState !== FORWARD_FAILED;
}

export type DeliveryIris = Pick<ReturnType<typeof createIris>, "findMessage">;

export function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// What became of a sent transaction: its receipt, replaced in the wallet (seen onchain at its
// nonce), or unknown to the node by the timeout. Any other failure throws.
export type Followed = { outcome: "landed"; receipt: TransactionReceipt } | { outcome: "replaced" } | { outcome: "unknown" };

export async function followSent(client: PublicClient, hash: Hash, timeout: number): Promise<Followed> {
  try {
    return { outcome: "landed", receipt: await waitForSent(client, hash, timeout) };
  } catch (error) {
    if (error instanceof ReplacedError) return { outcome: "replaced" };
    if (error instanceof WaitForTransactionReceiptTimeoutError) return { outcome: "unknown" };
    throw error;
  }
}

// A transaction's receipt if it landed, else null. Read once, without waiting; a failed read throws.
export async function findReceipt(client: PublicClient, hash: Hash) {
  try {
    return await client.getTransactionReceipt({ hash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  }
}

// Polls until Iris has attested the message sent in the source transaction. Pending, including
// Iris being busy, is never a failure; anything Iris throws stops the run where it was.
export async function waitForAttestation(iris: DeliveryIris, route: Route, sourceHash: Hash, pollIntervalMs: number) {
  let interval = pollIntervalMs;
  for (;;) {
    const found = await iris.findMessage(route, sourceHash);
    if (found.state === "attested") return found;
    await sleep(interval);
    interval = Math.min(interval * POLL_BACKOFF, Math.max(MAX_POLL_INTERVAL_MS, pollIntervalMs));
  }
}

export function isNonceUsed(client: PublicClient, nonce: Hex) {
  return client
    .readContract({ address: MESSAGE_TRANSMITTER, abi: messageTransmitterAbi, functionName: "usedNonces", args: [nonce] })
    .then((used) => used !== BigInt(0));
}

// Circle's forward transaction, when it's known to have delivered: Iris says it did, or its receipt does.
export async function confirmedForward(destinationClient: PublicClient, attested: AttestedMessage) {
  const { forwardHash, forwardState } = attested;
  if (!forwardHash) return null;
  if (isForwardDelivered(forwardState)) return forwardHash;
  const receipt = await findReceipt(destinationClient, forwardHash);
  return receipt?.status === "success" ? forwardHash : null;
}

// The destination transaction that delivered the message, found from MessageTransmitterV2's event
// by its nonce, which only that one delivery can carry. The search starts at the source
// transaction's time, less the skew margin. Null when it isn't found. A read that fails throws.
export async function findDelivery({ source, destination }: Route, nonce: Hex, sourceBlock: bigint, wagmiConfig: Config) {
  const client = publicFor(wagmiConfig, destination);
  const sent = await publicFor(wagmiConfig, source).getBlock({ blockNumber: sourceBlock });
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const fromBlock = await blockAtOrBefore(sent.timestamp - CLOCK_SKEW_SECONDS, latest, async (blockNumber) => {
    return (await client.getBlock({ blockNumber })).timestamp;
  });
  return findInWindows(client, destination, fromBlock, async (from, to) => {
    const logs = await client.request({
      method: "eth_getLogs",
      params: [
        {
          address: MESSAGE_TRANSMITTER,
          topics: [MESSAGE_RECEIVED_TOPIC, null, nonce],
          fromBlock: toHex(from),
          toBlock: toHex(to),
        },
      ],
    });
    // Not trusting the RPC to have applied the filter: the contract, event and nonce are checked too.
    return logs
      .filter(
        (log) =>
          !log.removed &&
          isAddressEqual(log.address, MESSAGE_TRANSMITTER) &&
          log.topics[0]?.toLowerCase() === MESSAGE_RECEIVED_TOPIC.toLowerCase() &&
          log.topics[2]?.toLowerCase() === nonce.toLowerCase(),
      )
      .map((log) => log.transactionHash);
  });
}

// What a revert says: the require message, the custom error's name, or viem's summary.
export function revertReason(error: BaseError) {
  const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError) {
    return reverted.reason ?? reverted.data?.errorName ?? reverted.signature ?? reverted.shortMessage;
  }
  return error.shortMessage;
}

// The destination won't take the delivery, or the wallet can't pay its gas. Nothing was sent.
export class DeliveryRefusedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "DeliveryRefusedError";
  }
}

// One receiveMessage from the connected wallet, returning its hash once sent. Anyone may deliver:
// the message left the caller open. Null when the message was delivered since the last check.
export async function sendDelivery(route: Route, attested: AttestedMessage, wagmiConfig: Config): Promise<Hash | null> {
  const { destination } = route;
  const destinationClient = publicFor(wagmiConfig, destination);
  const wallet = await walletFor(wagmiConfig, destination);
  // A delivery sent before a reload may still be pending. It hasn't used the nonce yet, so the
  // simulation below would pass, and sending again would pay its gas twice.
  await checkNothingPending(wagmiConfig, destination, wallet.account.address, "this delivery");
  const call = {
    account: wallet.account,
    address: MESSAGE_TRANSMITTER,
    abi: messageTransmitterAbi,
    functionName: "receiveMessage",
    args: [attested.message, attested.attestation],
  } as const;
  let request;
  try {
    ({ request } = await destinationClient.simulateContract(call));
  } catch (error) {
    if (!isRevert(error)) throw error;
    // Circle may have delivered it since the last check.
    if (await isNonceUsed(destinationClient, attested.nonce)) return null;
    throw new DeliveryRefusedError(`${destination.name} rejected the delivery: ${revertReason(error)}`, error);
  }
  const [gas, fees, balance] = await Promise.all([
    destinationClient.estimateContractGas(call),
    destinationClient.estimateFeesPerGas(),
    destinationClient.getBalance({ address: wallet.account.address }),
  ]);
  const needed = gas * fees.maxFeePerGas;
  if (balance < needed) {
    throw new DeliveryRefusedError(
      `Delivering needs ${formatTokenAmount(needed, destination.gasDecimals)} ${destination.gasSymbol} on ${destination.name} for gas, ` +
        `and your wallet holds ${formatTokenAmount(balance, destination.gasDecimals)}. ` +
        `Get ${destination.gasSymbol} at ${destination.faucetUrl}, then retry.`,
    );
  }
  return wallet.writeContract(request);
}
