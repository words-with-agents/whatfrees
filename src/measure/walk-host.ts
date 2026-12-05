// The walker process `createWalkHost` starts. A file of its own, so the child runs only the walker:
// launching the module that called it would run that program's startup again once it's bundled.
import { serveWalks } from "./index.ts";

serveWalks(Number(process.argv[2]), Number(process.argv[3]));
