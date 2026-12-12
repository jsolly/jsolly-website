declare module "jsdom" {
	export interface JSDOMOptions {
		contentType?: string;
		url?: string;
	}

	export class JSDOM {
		constructor(html?: string, options?: JSDOMOptions);
		readonly window: Window &
			typeof globalThis & {
				close(): void;
			};
		static fragment(html: string): DocumentFragment;
	}
}
