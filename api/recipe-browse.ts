import { join } from "node:path";
import { BROWSE_FRAGMENTS_DIR } from "../src/components/recipes/recipe-browse-fragments.js";
import { createBrowseHandler } from "../src/components/recipes/recipe-browse-handler.js";
import { parseMaintenanceMode } from "../src/lib/build-env.js";

// The Vercel production function: native browsing over the deployment's own
// files, under its maintenance switch.
const directory = process.cwd();

export default {
	fetch: createBrowseHandler({
		dist: join(directory, "dist"),
		fragments: join(directory, BROWSE_FRAGMENTS_DIR),
		maintenance: parseMaintenanceMode(process.env.MAINTENANCE_MODE),
	}),
};
