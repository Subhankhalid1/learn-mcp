// Import this file FIRST in index.ts. Do not remove it.
//
// Better Auth and the MCP library both use zod, and in the bundle zod is set up lazily
// (the bundler wraps it). The MCP library builds schemas the moment it loads, so zod must
// be ready before it does, or the Worker fails to start with "ZodLazy is not a
// constructor". Importing zod in a file that actually runs a zod function, and loading
// that file first, forces zod to be ready in time. A bare `import "zod"` is not enough:
// the bundler throws it away because zod is marked as having no side effects.
import { z } from "zod";

z.string();
