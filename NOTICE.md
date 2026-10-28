# Notices

The debugger adapter defaults and the DAP debug workflow are derived from the `debug` tool in [oh-my-pi](https://github.com/can1357/oh-my-pi), which is licensed under MIT. The upstream notice is included in `LICENSES/oh-my-pi-MIT.txt`.

The TypeScript DAP client and Content-Length message framer are extracted from oh-my-pi's `src/dap/client.ts` and `src/jsonrpc/message-framing.ts`, with Node.js process/socket transports replacing host runtime dependencies. The CLI, workspace broker, configuration, hook, and Frida DAP adapter are standalone TypeScript modules.

Upstream checkout used for extraction: `can1357/oh-my-pi` commit `3a2758b68f7c8e6bdf22c3a76b86c8675e5e0c9e`. The extracted modules retain the upstream MIT notice in `LICENSES/oh-my-pi-MIT.txt`.
