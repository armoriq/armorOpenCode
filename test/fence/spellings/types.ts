type T0 = typeof import("node:http");
type T1 = Array<typeof import("node:https")>;
type T2 = typeof import("axios") | typeof import("undici");
function t3(a: typeof import("http2"), b: typeof import("tls")): void {}
