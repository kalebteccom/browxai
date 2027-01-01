// Surface registry. pages/index.ts calls `register()` for every surface; the
// HTTP server reads `surfaces()` / `routeFor()` / `socketFor()`.

import type { Surface, Route, SocketRoute } from "./types.js";

const SURFACES: Surface[] = [];
const RESERVED_PATHS = new Set(["/", "/index.html", "/healthz"]);

export function register(surface: Surface): void {
  if (SURFACES.some((s) => s.id === surface.id)) {
    throw new Error(`duplicate surface id: ${surface.id}`);
  }
  if (RESERVED_PATHS.has(surface.path)) {
    throw new Error(`reserved surface path: ${surface.path}`);
  }
  if (SURFACES.some((s) => s.path === surface.path)) {
    throw new Error(`duplicate surface path: ${surface.path}`);
  }
  const seenRoutes = new Set<string>();
  for (const r of surface.routes ?? []) {
    if (RESERVED_PATHS.has(r.path)) {
      throw new Error(`reserved route path: ${r.path}`);
    }
    const key = `${r.method} ${r.path}`;
    if (
      seenRoutes.has(key) ||
      SURFACES.some((s) => (s.routes ?? []).some((e) => e.method === r.method && e.path === r.path))
    ) {
      throw new Error(`duplicate route: ${key}`);
    }
    seenRoutes.add(key);
  }
  const seenSockets = new Set<string>();
  for (const sock of surface.sockets ?? []) {
    if (RESERVED_PATHS.has(sock.path)) {
      throw new Error(`reserved socket path: ${sock.path}`);
    }
    if (
      seenSockets.has(sock.path) ||
      SURFACES.some((s) => (s.sockets ?? []).some((e) => e.path === sock.path))
    ) {
      throw new Error(`duplicate socket path: ${sock.path}`);
    }
    seenSockets.add(sock.path);
  }
  SURFACES.push(surface);
}

export function surfaces(): readonly Surface[] {
  return SURFACES;
}

export function pageFor(pathname: string): Surface | undefined {
  return SURFACES.find((s) => s.path === pathname);
}

export function routeFor(method: string, pathname: string): Route | undefined {
  let getFallback: Route | undefined;
  for (const s of SURFACES) {
    for (const r of s.routes ?? []) {
      if (r.path !== pathname) continue;
      if (r.method === method) return r;
      if (method === "HEAD" && r.method === "GET" && !getFallback) getFallback = r;
    }
  }
  return getFallback;
}

export function allowedMethodsFor(pathname: string): string[] {
  const methods = new Set<string>();
  for (const s of SURFACES) {
    if (s.path === pathname) {
      methods.add("GET");
      methods.add("HEAD");
    }
    for (const r of s.routes ?? []) {
      if (r.path !== pathname) continue;
      methods.add(r.method);
      if (r.method === "GET") methods.add("HEAD");
    }
  }
  return [...methods].sort();
}

export function socketFor(pathname: string): SocketRoute | undefined {
  for (const s of SURFACES) {
    for (const sock of s.sockets ?? []) {
      if (sock.path === pathname) return sock;
    }
  }
  return undefined;
}
