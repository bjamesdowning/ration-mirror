import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Regression guard: raster files under public/static must be real
 * binaries. A GitLab add_commit without `encoding: base64` stores the
 * base64 string as text, which is what broke the v1.13.13
 * import-recipe-from-video walkthrough and OG images.
 */
const ROOT = join(process.cwd(), "public/static");
const EXTENSIONS = new Set([".webp", ".png", ".jpg", ".jpeg"]);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF = Buffer.from("RIFF");
const WEBP = Buffer.from("WEBP");

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const st = statSync(path);
		if (st.isDirectory()) {
			walk(path, out);
			continue;
		}
		if (EXTENSIONS.has(extname(name).toLowerCase())) out.push(path);
	}
	return out;
}

function hasMagic(file: string, buf: Buffer): boolean {
	const ext = extname(file).toLowerCase();
	if (ext === ".webp") {
		return buf.subarray(0, 4).equals(RIFF) && buf.subarray(8, 12).equals(WEBP);
	}
	if (ext === ".png") {
		return buf.subarray(0, 4).equals(PNG);
	}
	if (ext === ".jpg" || ext === ".jpeg") {
		return buf.subarray(0, 3).equals(JPEG);
	}
	return false;
}

describe("public/static image magic bytes", () => {
	const files = walk(ROOT);

	it("finds raster images under public/static", () => {
		expect(files.length).toBeGreaterThan(0);
	});

	it("starts every webp, png, and jpeg with the correct magic bytes", () => {
		const violations: string[] = [];
		for (const file of files) {
			const buf = readFileSync(file);
			if (!hasMagic(file, buf)) {
				violations.push(relative(process.cwd(), file));
			}
		}
		expect(violations).toEqual([]);
	});
});
