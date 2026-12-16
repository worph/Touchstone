/**
 * The two js-yaml 3 functions `reports.ts` uses. js-yaml 3 ships no types of its own and the
 * `@types/js-yaml` line for it has had no release since 2023, so the surface is declared here
 * rather than taken on as a second unmaintained dependency.
 */
declare module 'js-yaml' {
  const yaml: {
    /** YAML → value, default safe schema (no `!!js/*` tags). */
    safeLoad(str: string): unknown;
    /** value → YAML, default safe schema, insertion order of keys preserved. */
    safeDump(obj: unknown): string;
  };
  export default yaml;
}
