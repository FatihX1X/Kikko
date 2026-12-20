import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { cleanName, contactError, nameOf, normalizeContacts, removeContact, upsertContact } from "./contacts";

const A = Keypair.random().publicKey();
const B = Keypair.random().publicKey();

describe("address book", () => {
  it("adds, renames and removes contacts", () => {
    let list = upsertContact([], "Mom", A);
    list = upsertContact(list, "Ali", B);
    expect(list.map((c) => c.name)).toEqual(["Ali", "Mom"]);
    expect(nameOf(list, A)).toBe("Mom");
    list = upsertContact(list, "Mother", A, A);
    expect(nameOf(list, A)).toBe("Mother");
    expect(list).toHaveLength(2);
    list = removeContact(list, B);
    expect(nameOf(list, B)).toBeNull();
  });

  it("refuses bad input and duplicates", () => {
    const list = upsertContact([], "Mom", A);
    expect(contactError(list, "", B)).toMatch(/name/);
    expect(contactError(list, "X", "GBAD")).toMatch(/valid/);
    expect(contactError(list, "Other", A)).toMatch(/already saved/);
    expect(contactError(list, "mom", B)).toMatch(/same name|this name/);
    expect(() => upsertContact(list, "mom", B)).toThrow();
  });

  it("cleans names and drops broken stored entries", () => {
    expect(cleanName("  a\u202eb \n c ")).toBe("a b c");
    expect(cleanName("x".repeat(80))).toHaveLength(40);
    expect(normalizeContacts([{ name: "A", address: A }, { name: "dup", address: A }, { name: 3 }, null, "x"])).toEqual([
      { name: "A", address: A },
    ]);
    expect(normalizeContacts("nope")).toEqual([]);
  });
});
