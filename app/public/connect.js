/**
 * Connect a web app to a Kikko vault, a Stellar contract account (C…) that
 * signs with ML-DSA-65.
 *
 *   import { KikkoWallet } from "https://kikko-xi.vercel.app/connect.js";
 *
 *   const kikko = new KikkoWallet();
 *   const { address } = await kikko.getAddress();                 // C…
 *   const { hash } = await kikko.signAndSubmitTransaction(xdr);   // Kikko pays the fee
 *
 * Every request opens a small Kikko window, where the person reads what is
 * asked and allows or refuses it. Keys never leave that window. The methods
 * are those of SEP-43, and the class has the shape wallet pickers expect from
 * a wallet module, so it can be added to one as it is.
 *
 * No dependencies. Types are in connect.d.ts next to this file.
 */

export const KIKKO_URL = "https://kikko-xi.vercel.app";
export const KIKKO_ID = "kikko";

const PROTOCOL = 1;
const TESTNET = "Test SDF Network ; September 2015";
const POPUP = { width: 460, height: 760 };

/** SEP-43 error codes. */
const INVALID_REQUEST = -3;
const REJECTED = -4;

export class KikkoError extends Error {
  /** @param {number} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = "KikkoError";
    this.code = code;
  }
}

export class KikkoWallet {
  // What a wallet picker shows and filters by.
  moduleType = "BRIDGE_WALLET";
  productId = KIKKO_ID;
  productName = "Kikko";

  #url;
  #origin;
  #networkPassphrase;
  #open = null;

  /** @param {{ walletUrl?: string, networkPassphrase?: string }} [options] */
  constructor({ walletUrl = KIKKO_URL, networkPassphrase = TESTNET } = {}) {
    const url = new URL(walletUrl);
    this.#origin = url.origin;
    this.#url = url.origin;
    this.#networkPassphrase = networkPassphrase;
    this.productUrl = this.#url;
    this.productIcon = `${this.#url}/favicon.svg`;
  }

  async isAvailable() {
    return typeof window !== "undefined";
  }

  /** The connected vault, or null. Remembered in this browser until `disconnect()`. */
  get address() {
    try {
      return localStorage.getItem(this.#storageKey);
    } catch {
      return null;
    }
  }

  get #storageKey() {
    return `kikko.address:${this.#origin}`;
  }

  #remember(address) {
    try {
      if (address) localStorage.setItem(this.#storageKey, address);
      else localStorage.removeItem(this.#storageKey);
    } catch {
      // Private mode: the app asks again after a reload.
    }
  }

  /** Asks the person to connect a vault. Answers at once when this site is already connected. */
  async getAddress(params = {}) {
    if (params.skipRequestAccess && this.address) return { address: this.address };
    const { address } = await this.#ask("connect", { networkPassphrase: this.#networkPassphrase });
    this.#remember(address);
    return { address };
  }

  async getNetwork() {
    return { network: this.#networkPassphrase === TESTNET ? "TESTNET" : "CUSTOM", networkPassphrase: this.#networkPassphrase };
  }

  /**
   * Has the vault approve the contract call in `xdr`, a transaction with one
   * contract call. It does not have to be simulated, and its source can be any
   * account: a vault approves the call, it never is a transaction's source.
   *
   * With `submit: true` Kikko sends the call and pays the fee; the answer then
   * has the `hash`. Without it you get the transaction back with the vault's
   * approval and fresh resources, ready for its source account to sign.
   */
  async signTransaction(xdr, opts = {}) {
    return this.#ask("signTransaction", {
      xdr,
      submit: opts.submit === true,
      address: opts.address ?? this.address ?? undefined,
      networkPassphrase: opts.networkPassphrase ?? this.#networkPassphrase,
    });
  }

  /** `signTransaction` with `submit: true`: Kikko sends the call and pays the fee. */
  async signAndSubmitTransaction(xdr, opts = {}) {
    return this.signTransaction(xdr, { ...opts, submit: true });
  }

  /**
   * Has the vault sign one authorization. Give it a `SorobanAuthorizationEntry`
   * to get the signed entry back, or a `HashIdPreimage` (as SEP-43 has it) to
   * get the bare ML-DSA-65 signature. Both are base64 XDR.
   */
  async signAuthEntry(authEntry, opts = {}) {
    return this.#ask("signAuthEntry", {
      authEntry,
      address: opts.address ?? this.address ?? undefined,
      networkPassphrase: opts.networkPassphrase ?? this.#networkPassphrase,
    });
  }

  /** A vault signs contract calls only. To sign someone in, use SEP-45, which `signAuthEntry` covers. */
  async signMessage() {
    throw new KikkoError(INVALID_REQUEST, "A Kikko vault does not sign plain messages. To sign in, use SEP-45 with signAuthEntry.");
  }

  /** Forgets the vault on this site. The person can also disconnect the site in Kikko's settings. */
  async disconnect() {
    this.#remember(null);
  }

  /** Opens Kikko, hands it one request and waits for the answer. */
  async #ask(method, params) {
    if (this.#open && !this.#open.closed) {
      this.#open.focus();
      throw new KikkoError(INVALID_REQUEST, "Kikko is still open with an earlier request. Answer that one first.");
    }
    const id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const popup = this.#window(id) ?? (await this.#button(id));
    this.#open = popup;
    try {
      return await new Promise((resolve, reject) => {
        const finish = (settle, value) => {
          window.removeEventListener("message", onMessage);
          clearInterval(watch);
          settle(value);
        };
        const onMessage = (e) => {
          // Only the window opened here, and only while it shows Kikko.
          if (e.source !== popup || e.origin !== this.#origin || e.data?.kikko !== PROTOCOL) return;
          if (e.data.type === "ready") {
            popup.postMessage({ kikko: PROTOCOL, type: "request", id, method, params }, this.#origin);
          } else if (e.data.type === "response" && e.data.id === id) {
            const { result, error } = e.data;
            if (error) finish(reject, new KikkoError(Number(error.code) || -1, String(error.message || "Kikko could not do this")));
            else finish(resolve, result);
          }
        };
        const watch = setInterval(() => {
          if (popup.closed) finish(reject, new KikkoError(REJECTED, "The Kikko window was closed before anything was approved."));
        }, 400);
        window.addEventListener("message", onMessage);
      });
    } finally {
      this.#open = null;
    }
  }

  #window(id) {
    const { width, height } = POPUP;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 3));
    return window.open(`${this.#url}/#/apps?r=${id}`, "kikko", `popup,width=${width},height=${height},left=${left},top=${top}`);
  }

  /** Browsers only open a window right after a click. When too much time went by, ask for another one. */
  #button(id) {
    return new Promise((resolve, reject) => {
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;inset:auto 16px 16px auto;z-index:2147483647";
      const root = host.attachShadow({ mode: "closed" });
      root.innerHTML = `<style>
        div{display:flex;gap:8px;align-items:center;padding:12px;border-radius:8px;background:#fbfcfa;color:#1f2622;border:1px solid #dde2db;box-shadow:0 8px 30px rgb(0 0 0/.18);font:14px/1.4 system-ui,sans-serif}
        button{font:inherit;border:0;border-radius:6px;padding:9px 14px;cursor:pointer;background:#1a6340;color:#fff}
        button+button{background:none;color:inherit;padding:9px}
      </style><div role="dialog" aria-label="Kikko"><button type="button">Continue in Kikko</button><button type="button">Cancel</button></div>`;
      const [go, cancel] = root.querySelectorAll("button");
      go.addEventListener("click", () => {
        const popup = this.#window(id);
        host.remove();
        if (popup) resolve(popup);
        else reject(new KikkoError(REJECTED, "The browser blocked the Kikko window. Allow pop-ups for this site and try again."));
      });
      cancel.addEventListener("click", () => {
        host.remove();
        reject(new KikkoError(REJECTED, "Cancelled"));
      });
      document.body.append(host);
      go.focus();
    });
  }
}
