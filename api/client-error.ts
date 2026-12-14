import { handleClientError } from "../src/lib/client-error-server.js";

// The Vercel production function that receives browser error reports.
export default { fetch: handleClientError };
