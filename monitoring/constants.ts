// Keep this module dependency-free: the no-install OIDC report job imports WIDTHS.
// The hosts a check may verify over plain http: the runner's own loopback.
// Any other origin must use https.
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
	"127.0.0.1",
	"localhost",
	"[::1]",
]);

// The viewport widths each page is audited at, desktop then mobile.
export const WIDTHS = [1280, 390] as const;

export type Width = (typeof WIDTHS)[number];

// One route per src/pages template, plus each variant a template renders
// differently, audited at both widths in PR CI. A new template needs an entry.
export const SAMPLE = [
	"/",
	"/about/",
	"/contact/",
	"/privacy/",
	"/terms/",
	"/404.html",
	"/500.html",
	"/blog/",
	"/blog/all-posts/",
	// Blog categories: an active category and a retired-category notice.
	"/blog/category/web-dev/",
	"/blog/category/uncategorized/",
	"/blog/search/",
	"/blog/works-cited/",
	// Blog posts: one with code blocks, tables and images, one with body
	// headings and an iframe embed, and one whose hero image has an attribution
	// caption.
	"/blog/UI-enhancement-leads-to-major-architecture-changes/",
	"/blog/Adding-spell-check-django-ckeditor/",
	"/blog/Exploring-the-STAC-APIs-with-IPython-Notebooks/",
	"/recipes/",
	"/recipes/all/",
	"/recipes/meals/",
	"/recipes/smoothies/",
	"/recipes/saved/",
	// Recipe pages: an original recipe, an imported `source-` recipe and a
	// retirement notice, which renders without the recipe island.
	"/recipes/greek-turkey-patties/",
	"/recipes/source-garlic-butter-chicken-with-cauliflower-rice/",
	"/recipes/tomato-lentil-and-chicken-bake/",
];
