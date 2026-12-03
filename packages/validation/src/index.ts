// Browser-safe validation schemas shared by the agent, the API and the web app (the IP address, pagination
// and time-range schemas arrive with E3-3 to E3-5). Server-only helpers (environment parsing, which can
// exit the process) live under the separate `@smd/validation/env` entry point and must never be imported
// from code that reaches the browser.
export {};
