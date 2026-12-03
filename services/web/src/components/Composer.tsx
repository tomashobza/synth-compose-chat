import { useRef, useState, type FormEvent } from "react";

const TYPING_EVERY_MS = 2000;

export function Composer({
  onSend,
  onTyping,
  disabled,
}: {
  onSend: (body: string) => void;
  onTyping: () => void;
  disabled: boolean;
}) {
  const [body, setBody] = useState("");
  const lastTyping = useRef(0);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!body.trim()) return;
    onSend(body);
    setBody("");
  }

  function change(value: string) {
    setBody(value);
    const now = Date.now();
    if (value && now - lastTyping.current > TYPING_EVERY_MS) {
      lastTyping.current = now;
      onTyping();
    }
  }

  return (
    <form className="composer" onSubmit={submit}>
      <input
        aria-label="Message"
        value={body}
        onChange={(e) => change(e.target.value)}
        maxLength={4000}
        disabled={disabled}
        placeholder="Write a message"
      />
      <button type="submit" disabled={disabled || !body.trim()}>
        Send
      </button>
    </form>
  );
}
