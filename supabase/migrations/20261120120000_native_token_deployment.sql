-- Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
--
-- Licensed under the Apache License, Version 2.0 (the "License");
-- you may not use this file except in compliance with the License.
-- You may obtain a copy of the License at
--
--     http://www.apache.org/licenses/LICENSE-2.0
--
-- Unless required by applicable law or agreed to in writing, software
-- distributed under the License is distributed on an "AS IS" BASIS,
-- WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
-- See the License for the specific language governing permissions and
-- limitations under the License.
--
-- SPDX-License-Identifier: Apache-2.0

-- Tokens are now deployed natively by CCTP's CrossChainTokenService instead of registered as custom
-- tokens. Arc takes one step, deployCrossChainToken. Every other network takes two: the issuer
-- sends deployRemoteCrossChainToken on Arc, then Circle delivers it and the token appears there.

-- Assets set up the old way can't be used by the new code. They're testnet samples, so they go.
-- Their images stay in the asset-images bucket, unused.
delete from public.transfers;
delete from public.issuer_mints;
delete from public.setup_transactions;
delete from public.assets;

-- The length of setupStepsOn(chain) in lib/assets.ts.
create function private.setup_step_count(chain public.chain)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when chain = 'arc-testnet' then 1 else 2 end
$$;

revoke execute on function private.setup_step_count(public.chain) from public;
grant execute on function private.setup_step_count(public.chain) to authenticated;

-- The token exists on a chain once its last step is confirmed, so that step saves the address.
alter table public.setup_transactions
  drop constraint setup_transactions_step_check,
  add constraint setup_transactions_step_check
    check (step >= 0 and step < private.setup_step_count(chain)),
  drop constraint setup_transactions_check,
  add constraint setup_transactions_check
    check ((step = private.setup_step_count(chain) - 1 and state = 'confirmed') = (token_address is not null));

create or replace function private.is_chain_enabled(asset_id uuid, chain public.chain)
returns boolean
language sql
stable
set search_path = ''
as $$
  select count(*) = private.setup_step_count(is_chain_enabled.chain) from public.setup_transactions as done
  where done.asset_id = is_chain_enabled.asset_id
    and done.chain = is_chain_enabled.chain
    and done.state = 'confirmed'
$$;
