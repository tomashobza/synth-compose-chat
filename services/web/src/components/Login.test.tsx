import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Api } from "../api";
import { Login } from "./Login";

afterEach(cleanup);

function respond(status: number, body: unknown) {
  return vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
}

function fill(username: string, password: string) {
  fireEvent.change(screen.getByLabelText("Username"), { target: { value: username } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
}

describe("Login", () => {
  it("signs in and hands back the session", async () => {
    const session = { token: "t", user: { id: "1", username: "ana", displayName: "Ana" } };
    const fetchImpl = respond(200, session);
    const onSession = vi.fn();
    render(<Login api={new Api(null, fetchImpl)} onSession={onSession} />);
    fill("ana", "password123");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(onSession).toHaveBeenCalledWith(session));
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/auth/login",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("shows the server's error message", async () => {
    const fetchImpl = respond(401, {
      error: { code: "unauthorized", message: "invalid username or password" },
    });
    render(<Login api={new Api(null, fetchImpl)} onSession={vi.fn()} />);
    fill("ana", "wrongpass1");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("invalid username or password");
  });

  it("switches to registration", async () => {
    const fetchImpl = respond(201, {
      token: "t",
      user: { id: "1", username: "bo", displayName: "bo" },
    });
    render(<Login api={new Api(null, fetchImpl)} onSession={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Register/ }));
    fill("newbie", "password123");
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() =>
      expect(fetchImpl).toHaveBeenCalledWith("/api/auth/register", expect.anything()),
    );
  });
});
