# GDB

GDB reports `initialized` before launch. The CLI waits until breakpoints and `configurationDone` are sent before issuing its launch/attach request. Source breakpoints can initially have `reason: pending`; check breakpoint events after launch. GDB's default main-entry stop has reason `breakpoint` and remains paused: inspect it, then continue again. To run directly to your source breakpoint, use `--launch-json '{"stopOnEntry":false,"stopAtBeginningOfMainSubprogram":false}'`.
