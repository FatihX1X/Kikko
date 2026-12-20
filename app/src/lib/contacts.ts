import { useCallback, useEffect, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";

/** A saved recipient. Lives only in this browser; nothing is sent anywhere. */
export interface Contact {
  name: string;
  address: string;
}

const KEY = "kikko.contacts.v1";
const CHANGED = "kikko-contacts";
export const MAX_CONTACTS = 100;
export const MAX_NAME = 40;

const validAddress = (a: string) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a);

/** Trims a name to one plain line. */
export function cleanName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
}

/** Keeps only well-formed entries, one per address, sorted by name. */
export function normalizeContacts(raw: unknown): Contact[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Contact[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const { name, address } = c as Record<string, unknown>;
    if (typeof name !== "string" || typeof address !== "string") continue;
    const n = cleanName(name);
    const a = address.trim();
    if (!n || !validAddress(a) || seen.has(a)) continue;
    seen.add(a);
    out.push({ name: n, address: a });
    if (out.length >= MAX_CONTACTS) break;
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

export function loadContacts(): Contact[] {
  try {
    return normalizeContacts(JSON.parse(localStorage.getItem(KEY) ?? "[]"));
  } catch {
    return [];
  }
}

function store(list: Contact[]) {
  localStorage.setItem(KEY, JSON.stringify(list));
  window.dispatchEvent(new Event(CHANGED));
}

/** Checks a new contact; returns an error message or null. */
export function contactError(list: Contact[], name: string, address: string, editing?: string): string | null {
  const n = cleanName(name);
  const a = address.trim();
  if (!n) return "Enter a name";
  if (!validAddress(a)) return "Enter a valid Stellar address (starts with G or C)";
  if (list.some((c) => c.address === a && c.address !== editing)) return "This address is already saved";
  if (list.some((c) => c.name.toLowerCase() === n.toLowerCase() && c.address !== editing)) return "You already have a contact with this name";
  if (!editing && list.length >= MAX_CONTACTS) return `You can save up to ${MAX_CONTACTS} contacts`;
  return null;
}

/** Adds or renames a contact. `editing` is the address of the entry being changed. */
export function upsertContact(list: Contact[], name: string, address: string, editing?: string): Contact[] {
  const err = contactError(list, name, address, editing);
  if (err) throw new Error(err);
  const rest = list.filter((c) => c.address !== (editing ?? address.trim()));
  return normalizeContacts([...rest, { name: cleanName(name), address: address.trim() }]);
}

export function removeContact(list: Contact[], address: string): Contact[] {
  return list.filter((c) => c.address !== address);
}

export function nameOf(list: Contact[], address: string | null | undefined): string | null {
  if (!address) return null;
  return list.find((c) => c.address === address)?.name ?? null;
}

/** Contacts kept in step across screens and tabs. */
export function useContacts() {
  const [list, setList] = useState<Contact[]>(loadContacts);
  useEffect(() => {
    const reload = () => setList(loadContacts());
    const onStorage = (e: StorageEvent) => e.key === KEY && reload();
    window.addEventListener(CHANGED, reload);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CHANGED, reload);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const save = useCallback((name: string, address: string, editing?: string) => {
    store(upsertContact(loadContacts(), name, address, editing));
  }, []);
  const remove = useCallback((address: string) => {
    store(removeContact(loadContacts(), address));
  }, []);
  return { list, save, remove, nameOf: (a: string | null | undefined) => nameOf(list, a) };
}
