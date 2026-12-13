import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileDeployment } from "../src/components/recipes/recipe-browse-deployment.server.js";
import { BROWSE_FRAGMENTS_DIR } from "../src/components/recipes/recipe-browse-fragments.js";
import { createBrowseHandler } from "../src/components/recipes/recipe-browse-handler.js";
import { parseMaintenanceMode } from "../src/lib/build-env.js";

// The Vercel production function: the one place native browsing meets the
// deployment's files, its maintenance switch, randomness and the function log.
const directory = process.cwd();

export default {
	fetch: createBrowseHandler({
		deployment: fileDeployment({
			dist: join(directory, "dist"),
			fragments: join(directory, BROWSE_FRAGMENTS_DIR),
		}),
		maintenance: parseMaintenanceMode(process.env.MAINTENANCE_MODE),
		newSeed: () => randomBytes(8).toString("hex"),
		log: console,
	}),
};
