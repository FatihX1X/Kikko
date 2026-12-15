import { Buffer } from "buffer";

// stellar-sdk expects a global Buffer in the browser.
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
