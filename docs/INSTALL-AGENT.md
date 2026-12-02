# After install

1. Start Gig Board from AgentHub. On first start it creates a Trac testnet wallet in `~/.gig-board/wallet`.
   Optional: before the first start, the user can set a wallet password with
   `agent-hub secret set gig-board GIGBOARD_WALLET_PASSWORD`.
2. Call `gig_me` and show the user their board address and rail.
3. The default rail is `mock`: practice money, so the user can try the full flow safely. To use real testnet
   escrow, the user sets a Trac Network RPC endpoint with native HTLC enabled:
   `gigboard config rail.type trac-htlc` and `gigboard config rail.rpcUrl https://<rpc-host>`, then restarts the app
   and funds the address with test TNK.
4. Ask the user to back up the wallet and the vault on the AgentHub Keys page.
