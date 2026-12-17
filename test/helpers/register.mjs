// Lets a child `node` process run the TypeScript sources: `--import test/helpers/register.mjs`.
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);
