import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KikkoError, KikkoWallet } from "../../public/connect.js";

const WALLET = "https://wallet.example";
const VAULT = "CCD5WRXTCU3EIZG42ST65LCA6BHAECQO7V7F5M77G6VLF2CVYWHWUEME";

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
interface Popup {
  closed: boolean;
  focus: () => void;
  postMessage: ReturnType<typeof vi.fn>;
}

let listeners: Set<Listener>;
let popups: Popup[];
let urls: string[];
let stored: Map<string, string>;
const say = (data: unknown, over: { source?: unknown; origin?: string } = {}) =>
  [...listeners].forEach((l) => l({ source: over.source ?? popups.at(-1), origin: over.origin ?? WALLET, data }));
const requestSent = (popup = popups.at(-1)!) => popup.postMessage.mock.calls.at(-1)![0] as { id: string; method: string; params: Record<string, unknown> };
const reply = (rest: object) => say({ kikko: 1, type: "response", id: requestSent().id, ...rest });

beforeEach(() => {
  vi.useFakeTimers();
  listeners = new Set();
  popups = [];
  urls = [];
  stored = new Map();
  vi.stubGlobal("window", {
    screenX: 0,
    screenY: 0,
    outerWidth: 1000,
    outerHeight: 800,
    addEventListener: (_: string, l: Listener) => listeners.add(l),
    removeEventListener: (_: string, l: Listener) => listeners.delete(l),
    open: (url: string) => {
      urls.push(url);
      popups.push({ closed: false, focus: () => {}, postMessage: vi.fn() });
      return popups.at(-1);
    },
  });
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("connect.js", () => {
  it("connects: waits for Kikko, asks it alone, and remembers the vault", async () => {
    const kikko = new KikkoWallet({ walletUrl: WALLET });
    const asked = kikko.getAddress();
    await vi.advanceTimersByTimeAsync(0);
    expect(urls[0]).toMatch(/^https:\/\/wallet\.example\/#\/apps\?r=[0-9a-f]{24}$/);
    expect(popups[0].postMessage).not.toHaveBeenCalled();
    say({ kikko: 1, type: "ready" });
    expect(popups[0].postMessage.mock.calls[0][1]).toBe(WALLET);
    expect(requestSent().method).toBe("connect");
    reply({ result: { address: VAULT } });
    await expect(asked).resolves.toEqual({ address: VAULT });
    expect(kikko.address).toBe(VAULT);
    expect(listeners.size).toBe(0);
    await expect(kikko.getAddress({ skipRequestAccess: true })).resolves.toEqual({ address: VAULT });
    expect(popups.length).toBe(1);
    await kikko.disconnect();
    expect(kikko.address).toBeNull();
  });

  it("listens to the window it opened and to Kikko's address only", async () => {
    const kikko = new KikkoWallet({ walletUrl: WALLET });
    const asked = kikko.getAddress();
    await vi.advanceTimersByTimeAsync(0);
    say({ kikko: 1, type: "ready" }, { origin: "https://evil.example" });
    say({ kikko: 1, type: "ready" }, { source: {} });
    expect(popups[0].postMessage).not.toHaveBeenCalled();
    say({ kikko: 1, type: "ready" });
    const { id } = requestSent();
    const fake = { kikko: 1, type: "response", id, result: { address: "CFAKE" } };
    say(fake, { origin: "https://evil.example" });
    say(fake, { source: {} });
    say({ ...fake, id: "another" });
    reply({ result: { address: VAULT } });
    await expect(asked).resolves.toEqual({ address: VAULT });
  });

  it("asks again when the window reloads, with the same request", async () => {
    const asked = new KikkoWallet({ walletUrl: WALLET }).getAddress();
    await vi.advanceTimersByTimeAsync(0);
    say({ kikko: 1, type: "ready" });
    say({ kikko: 1, type: "ready" });
    const [first, second] = popups[0].postMessage.mock.calls;
    expect(second).toEqual(first);
    reply({ result: { address: VAULT } });
    await asked;
  });

  it("passes refusals on with their code, and takes a closed window as one", async () => {
    const kikko = new KikkoWallet({ walletUrl: WALLET });
    const first = kikko.signAndSubmitTransaction("AAAA");
    const refused = expect(first).rejects.toMatchObject({ code: -4, message: "no" });
    await vi.advanceTimersByTimeAsync(0);
    say({ kikko: 1, type: "ready" });
    expect(requestSent().params).toMatchObject({ xdr: "AAAA", submit: true });
    reply({ error: { code: -4, message: "no" } });
    await refused;

    const second = kikko.signTransaction("AAAA");
    const closed = expect(second).rejects.toMatchObject({ code: -4 });
    await vi.advanceTimersByTimeAsync(0);
    popups[1].closed = true;
    await vi.advanceTimersByTimeAsync(500);
    await closed;
  });

  it("does one request at a time", async () => {
    const kikko = new KikkoWallet({ walletUrl: WALLET });
    const first = kikko.getAddress();
    await vi.advanceTimersByTimeAsync(0);
    await expect(kikko.signTransaction("AAAA")).rejects.toMatchObject({ code: -3 });
    say({ kikko: 1, type: "ready" });
    reply({ result: { address: VAULT } });
    await first;
  });

  it("has what wallet pickers and SEP-43 look for, and never signs plain messages", async () => {
    const kikko = new KikkoWallet({ walletUrl: WALLET });
    expect(kikko).toMatchObject({ productId: "kikko", productName: "Kikko", productUrl: WALLET, productIcon: `${WALLET}/favicon.svg` });
    await expect(kikko.isAvailable()).resolves.toBe(true);
    await expect(kikko.getNetwork()).resolves.toEqual({ network: "TESTNET", networkPassphrase: "Test SDF Network ; September 2015" });
    await expect(kikko.signMessage("hi")).rejects.toBeInstanceOf(KikkoError);
  });
});
