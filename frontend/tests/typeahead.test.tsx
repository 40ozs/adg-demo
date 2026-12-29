// @vitest-environment jsdom
/**
 * The composer's Who and What fields: an ARIA combobox over `/principals?q=` (prefix) and `/search`, operable by keyboard,
 * and still a plain text field: typed text is submitted as it is.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { AccessComposer } from "@/components/AccessComposer";
import { mockApi } from "./list-support";

const person = (key: string, name: string) => ({ key, sid: key, display_name: name, sam_account_name: name.toLowerCase(), kind: "user" });

function server() {
  return mockApi((call) => {
    if (call.path === "/api/v1/principals") {
      return call.params.get("kind") === "users"
        ? { items: [person("S-1-5-21-1-2-3-1104", "Ada"), person("S-1-5-21-1-2-3-1105", "Adrian")], page: {} }
        : { items: [], page: {} };
    }
    if (call.path === "/api/v1/search") {
      return { directories: [{ resource_key: "\\\\fs01\\finance", path: "\\\\FS01\\Finance", server_key: "fs01", share_key: "fs01|finance", is_acl_boundary: true }] };
    }
    return {};
  });
}

describe("the Who field", () => {
  it("is a combobox that suggests identities by prefix and takes one with the keyboard", async () => {
    const api = server();
    const user = userEvent.setup();
    render(<AccessComposer />);
    const box = screen.getByRole("combobox", { name: "Identity" });
    expect(box).toHaveAttribute("aria-autocomplete", "list");
    expect(box).toHaveAttribute("aria-expanded", "false");

    await user.type(box, "ad");
    const list = await screen.findByRole("listbox", { name: "Matching identities" });
    expect(box).toHaveAttribute("aria-expanded", "true");
    expect(box).toHaveAttribute("aria-controls", list.id);
    // Both kinds are asked, each by prefix.
    expect(api.calls.filter((c) => c.path === "/api/v1/principals").map((c) => [c.params.get("kind"), c.params.get("q")])).toEqual([
      ["users", "ad"],
      ["groups", "ad"],
    ]);
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    expect(within(box.closest("fieldset") as HTMLElement).getByRole("status")).toHaveTextContent("2 suggestions");

    await user.keyboard("{ArrowDown}");
    const first = within(list).getAllByRole("option")[0] as HTMLElement;
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(box).toHaveAttribute("aria-activedescendant", first.id);
    await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
    // The field now holds the key the API is anchored on, and the list is closed.
    expect(box).toHaveValue("S-1-5-21-1-2-3-1104");
    expect(box).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on Escape without changing the text, and keeps free text as it was typed", async () => {
    server();
    const user = userEvent.setup();
    render(<AccessComposer />);
    const box = screen.getByRole("combobox", { name: "Identity" });
    await user.type(box, "fs01|S-1-5-32-544");
    await screen.findByRole("listbox", { name: "Matching identities" }, { timeout: 2000 }).catch(() => null);
    await user.keyboard("{Escape}");
    expect(box).toHaveAttribute("aria-expanded", "false");
    // Enter with nothing highlighted is not intercepted: it submits what was typed.
    expect(box).toHaveValue("fs01|S-1-5-32-544");
    expect((box.closest("form") as HTMLFormElement).getAttribute("method")).toBe("get");
  });

  it("offers nothing, and still works, when the suggestions cannot be read", async () => {
    mockApi(() => ({ status: 500, body: {} }));
    const user = userEvent.setup();
    render(<AccessComposer />);
    const box = screen.getByRole("combobox", { name: "Identity" });
    await user.type(box, "ada");
    await waitFor(() => expect(box).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(box).toHaveValue("ada");
  });
});

describe("the What field", () => {
  it("suggests directories from the global search and fills the key", async () => {
    const api = server();
    const user = userEvent.setup();
    render(<AccessComposer />);
    const box = screen.getByRole("combobox", { name: "Directory" });
    await user.type(box, "fs01");
    const option = await screen.findByRole("option", { name: /FS01\\Finance/ });
    expect(api.calls.some((c) => c.path === "/api/v1/search" && c.params.get("q") === "fs01")).toBe(true);
    await user.click(option);
    expect(box).toHaveValue("\\\\fs01\\finance");
  });
});
