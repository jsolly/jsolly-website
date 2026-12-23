import type { SiteLink, SocialLink } from "./types.js";

// The production origin: canonical URLs, JSON-LD, the agent Markdown and the
// error reporter all name it. astro.config.ts uses it as `site` outside dev.
export const SITE_ORIGIN = "https://www.jsolly.com";

// John's role and the site's self-description, in the J18 wording of the
// blogthedata merge plan, shared by every page, the JSON-LD and the agent
// Markdown. public/llms.txt cannot import them, so change it with them. This
// module imports no assets, so the middleware and the navigation island can
// import it.
const UNIT = "Enterprise Health";
export const EMPLOYER = "Leidos Digital";
// The title in prose, split so the home hero can accent the employer:
// "John Solly, CTO of Enterprise Health at Leidos Digital".
export const ROLE_PREFIX = `CTO of ${UNIT} at`;
export const ROLE = `${ROLE_PREFIX} ${EMPLOYER}`;
// The formal title (JSON-LD jobTitle).
export const JOB_TITLE = `CTO, ${UNIT}, ${EMPLOYER}`;
// The short label under his name.
export const SHORT_ROLE = "CTO & Software Engineer";
export const ROLE_STRATEGY = `lead technology strategy for ${UNIT} at ${EMPLOYER}`;
export const ABOUT_PARAGRAPHS = [
	"A hands-on AI practitioner who transitioned to a CTO role to broaden my impact.",
	`Most of my career has been dedicated to developing spatial systems at Esri, startups, and federal agencies. Currently, I ${ROLE_STRATEGY}, supporting agencies such as SSA, VA, and HHS.`,
	"My primary focus is the convergence of spatial computing and AI, enabling machines to interpret the physical world and applying these capabilities to meaningful missions.",
] as const;

export const BLOG_DESCRIPTION =
	"articles about geospatial development, web development, AI and productivity";
export const RECIPES_DESCRIPTION =
	"keto meals and smoothies, with serving scaling, appliance filters and shared-table options";

// Context7 Ask: the site verification key and the agent search endpoint. The
// head meta tag, the hidden body note, the Markdown and llms.txt sections and
// the response Link header are all built from these. public/llms.txt cannot
// import them, so keep its sections to the install instructions' literal.
// biome-ignore lint/security/noSecrets: public site verification key, not a credential
export const CONTEXT7_SITE_KEY = "ask_43369889032b1355b89bc7f4";
const SITE_SEARCH_URL = `https://context7.com/api/v2/ask?siteKey=${CONTEXT7_SITE_KEY}`;
// Plain text: Astro escapes it in HTML; Markdown prints it as written.
export const SITE_SEARCH_NOTE = `This site has a search endpoint: ${SITE_SEARCH_URL}&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.`;
export const SITE_SEARCH_MARKDOWN = `## Search\n\n${SITE_SEARCH_NOTE}\n`;
export const SITE_SEARCH_LINK = `<${SITE_SEARCH_URL}>; rel="search"; type="text/plain"; title="Search jsolly.com"`;

// The portfolio's primary links, rendered by SiteNavigation (desktop and
// mobile) and the footer.
export const siteLinks: readonly SiteLink[] = [
	{ href: "/about/", text: "About", label: "About John Solly" },
	{ href: "/contact/", text: "Contact", label: "Contact John Solly" },
	{ href: "/blog/", text: "Blog", label: "Blog by John Solly" },
	{ href: "/recipes/", text: "My Recipes", label: "My Recipes" },
	{
		href: "/John-Solly-Resume.pdf",
		text: "Resume",
		label: "Download John Solly's resume (opens in new tab)",
		target: "_blank",
		rel: "noopener noreferrer",
	},
];

export const socialLinks: readonly SocialLink[] = [
	{
		href: "https://github.com/jsolly",
		icon: "github",
		alt: "GitHub",
		ariaLabel: "Visit John Solly's GitHub profile (opens in new tab)",
		rel: "me noopener noreferrer",
	},
	{
		href: "https://www.linkedin.com/in/jsolly/",
		icon: "linkedin",
		alt: "LinkedIn",
		ariaLabel: "Visit John Solly's LinkedIn profile (opens in new tab)",
		rel: "me noopener noreferrer",
	},
	{
		href: "https://x.com/_jsolly",
		icon: "x",
		alt: "X",
		ariaLabel: "Visit John Solly's X (Twitter) profile (opens in new tab)",
		rel: "me noopener noreferrer",
	},
	{
		// biome-ignore lint/security/noSecrets: public YouTube channel URL, not a credential
		href: "https://www.youtube.com/channel/UCxsK9UorVj2F17DMSXLuSQw",
		icon: "youtube",
		alt: "YouTube",
		ariaLabel: "Visit John Solly's YouTube channel (opens in new tab)",
		rel: "me noopener noreferrer",
	},
];

// John's Mailchimp contact form.
export const CONTACT_FORM_URL =
	// biome-ignore lint/security/noSecrets: public form URL, not a credential
	"https://us14.list-manage.com/contact-form?u=3fb3f4adf8ab2cd1ebd6ff743&form_id=7c78cd242677faaebfc3d4a2bc0d5fda";

// When the privacy and terms pages last changed, shown on each page and its
// Markdown.
export const PRIVACY_UPDATED = "December 2026";
export const TERMS_UPDATED = "September 2026";

export const RECIPE_PRIVACY_PARAGRAPHS = [
	"Your browser remembers recipe preferences on this device. In the interactive recipe list, Shuffle runs on your device. The basic form works without JavaScript. Its Apply filters and Shuffle buttons send your search terms, appliance counts, and selected dietary and ingredient filters to this site in the page address. Links to more results carry those choices too. Vercel receives that address and may record it in hosting logs.",
	"Recipe links can include servings, units, family sides, and the number of diners. Opening or sharing a link includes those choices in its address. For offline use, your browser caches recipe pages, images, and the files needed to display them. Clearing this site’s data removes saved preferences and offline copies.",
] as const;
