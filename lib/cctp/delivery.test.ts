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

import { describe, expect, it } from "vitest";
import { isForwardDelivered, isForwarding } from "./delivery";

describe("isForwardDelivered", () => {
  it("is delivered when Iris says the forward minted", () => {
    expect(isForwardDelivered("COMPLETE")).toBe(true);
  });

  it("isn't delivered while the forward is pending, sent, confirmed, failed, unknown or unnamed", () => {
    for (const forwardState of ["PENDING", "SENT", "CONFIRMED", "FAILED", "complete", "SOMETHING_NEW", null]) {
      expect(isForwardDelivered(forwardState)).toBe(false);
    }
  });
});

describe("isForwarding", () => {
  it("is Circle's delivery while Circle forwards it", () => {
    expect(isForwarding({ forwarded: true, forwardState: null })).toBe(true);
    expect(isForwarding({ forwarded: true, forwardState: "CONFIRMED" })).toBe(true);
  });

  it("is the sender's delivery when the route didn't forward, or Circle gave up", () => {
    expect(isForwarding({ forwarded: false, forwardState: null })).toBe(false);
    expect(isForwarding({ forwarded: true, forwardState: "FAILED" })).toBe(false);
  });
});
