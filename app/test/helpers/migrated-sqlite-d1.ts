import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	compareMigrationNames,
	splitDrizzleStatements,
} from "~/lib/drizzle-sql";
import { createSqliteD1 } from "./sqlite-d1";

/** In-memory SQLite D1 with every drizzle migration applied, in wrangler order. */
export function createMigratedSqliteD1() {
	const created = createSqliteD1({ doubleQuotedStrings: true });
	const dir = join(process.cwd(), "drizzle");
	const files = readdirSync(dir)
		.filter((name) => name.endsWith(".sql"))
		.sort(compareMigrationNames);
	for (const file of files) {
		for (const statement of splitDrizzleStatements(
			readFileSync(join(dir, file), "utf8"),
		)) {
			created.sqlite.exec(statement);
		}
	}
	return created;
}
