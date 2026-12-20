import { useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { useContacts } from "../lib/contacts";
import { errorMessage, shortAddress } from "../lib/format";
import { Field } from "./ui";

const isAddress = (a: string) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a);

/**
 * A recipient input with the address book: saved people show as chips to pick,
 * and a new valid address can be saved under a name.
 */
export function RecipientField({
  value,
  onChange,
  error,
  exclude,
  label = "Recipient",
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string | null;
  /** An address never offered as a pick (your own vault). */
  exclude?: string;
  label?: string;
}) {
  const contacts = useContacts();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const v = value.trim();
  const known = contacts.nameOf(v);
  const picks = contacts.list.filter((c) => c.address !== exclude);
  const canSave = !known && !error && isAddress(v) && v !== exclude;

  function save() {
    try {
      contacts.save(name, v);
      setNaming(false);
      setName("");
      setSaveError(null);
    } catch (e) {
      setSaveError(errorMessage(e));
    }
  }

  return (
    <div className="stack-sm">
      <Field label={label} error={error} hint={known ? `Saved as ${known}` : "A Stellar account (G…) or contract (C…)"}>
        <input
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setNaming(false);
          }}
          placeholder="G… or C…"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
      </Field>
      {picks.length > 0 && (
        <div className="contact-chips" role="group" aria-label="Saved contacts">
          {picks.slice(0, 12).map((c) => (
            <button
              key={c.address}
              type="button"
              className={`chip-btn${c.address === v ? " chip-on" : ""}`}
              title={shortAddress(c.address, 6, 6)}
              onClick={() => onChange(c.address)}
            >
              {c.name}
            </button>
          ))}
        </div>
      )}
      {canSave && !naming && (
        <button type="button" className="text-btn" onClick={() => setNaming(true)}>
          Save this address as a contact
        </button>
      )}
      {canSave && naming && (
        <div className="stack-sm">
          <div className="input-with-btn">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name, e.g. Mom"
              maxLength={40}
              autoComplete="off"
              aria-label="Contact name"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  save();
                }
              }}
            />
            <button type="button" className="chip-btn" onClick={save} disabled={!name.trim()}>
              Save
            </button>
          </div>
          {saveError && <span className="field-error">{saveError}</span>}
        </div>
      )}
    </div>
  );
}
