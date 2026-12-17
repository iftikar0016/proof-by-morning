// `npm run build`: tsc does not copy the city screen's page, so this puts src/city/public into dist/city/public.
import { cpSync } from "node:fs";

cpSync("src/city/public", "dist/city/public", { recursive: true });
