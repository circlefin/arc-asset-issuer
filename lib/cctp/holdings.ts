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

// Balances and supply, read from each chain's token. Replaces rebuilding them from saved rows.

import { getAddress, isAddressEqual, type Address } from "viem";
import type { Config } from "wagmi";
import type { TransferActivity, TransferState } from "@/lib/activity";
import type { DeployedToken, Deployment } from "@/lib/assets";
import { findChain } from "@/lib/chains";
import { crossChainTokenAbi } from "./abis";
import { publicFor } from "./wallet";

// Each holder costs one balance read per network, all at once. Transfer rows that any signed-in
// wallet can write add holders, so the count is capped. Above it nothing is shown, rather than
// some balances shown as if they were all.
export const MAX_HOLDERS_READ = 100;

// Each holder once, whatever the address's case.
export function holdersToRead(holders: Address[]): Address[] {
  const unique = [...new Set(holders.map((holder) => getAddress(holder)))];
  if (unique.length > MAX_HOLDERS_READ) {
    throw new Error(
      `This asset has ${unique.length} wallets to read balances for, more than the ${MAX_HOLDERS_READ} this page reads. ` +
        "Balances and supply can't be shown.",
    );
  }
  return unique;
}

async function readDeployment(token: DeployedToken, holders: Address[], wagmiConfig: Config): Promise<Deployment> {
  const client = publicFor(wagmiConfig, findChain(token.chainId));
  const read = { address: token.tokenAddress, abi: crossChainTokenAbi } as const;
  const [supply, ...amounts] = await Promise.all([
    client.readContract({ ...read, functionName: "totalSupply" }),
    ...holders.map((holder) => client.readContract({ ...read, functionName: "balanceOf", args: [holder] })),
  ]);
  const balances: Deployment["balances"] = {};
  holders.forEach((holder, index) => {
    balances[getAddress(holder)] = amounts[index];
  });
  return { ...token, supply, balances };
}

// Every network's supply and each holder's balance there. Every read must succeed, so a dropped
// connection shows as an error, never as a zero balance. Async, so too many holders rejects too.
export async function readHoldings(tokens: DeployedToken[], holders: Address[], wagmiConfig: Config): Promise<Deployment[]> {
  const holdersRead = holdersToRead(holders);
  return Promise.all(tokens.map((token) => readDeployment(token, holdersRead, wagmiConfig)));
}

// Burned on the source and not yet minted on the destination. A transfer waiting for approval
// hasn't burned, a failed burn left nothing, and a complete one is minted. The database sums the
// same states in public.in_flight_transfer_totals, and a test checks the two lists match.
export const IN_FLIGHT_STATES: readonly TransferState[] = [
  "source-submitted",
  "awaiting-attestation",
  "delivering",
  "delivery-failed",
];

// The sender's transfers that are still saved as in flight, which only the sender can move on.
export function inFlightTransfersSentBy<Transfer extends Pick<TransferActivity, "state" | "sender">>(
  transfers: Transfer[],
  sender: Address,
) {
  return transfers.filter(
    (transfer) => IN_FLIGHT_STATES.includes(transfer.state) && isAddressEqual(transfer.sender, sender),
  );
}
