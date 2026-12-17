import React from "react";
import { render } from "@testing-library/react";
import Modal from "@/components/ui/Modal";

jest.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, def?: string) => def || key }),
}));

const modal = (isOpen: boolean, label: string) => (
  <Modal isOpen={isOpen} onClose={() => {}} title={label}>
    {label}
  </Modal>
);

describe("Modal body scroll lock", () => {
  beforeEach(() => {
    document.body.style.overflow = "";
  });

  it("locks scrolling while open and restores it on close", () => {
    const { rerender } = render(modal(true, "A"));
    expect(document.body.style.overflow).toBe("hidden");
    rerender(modal(false, "A"));
    expect(document.body.style.overflow).toBe("unset");
  });

  it("does not touch the body when a modal that was never opened renders", () => {
    document.body.style.overflow = "scroll";
    render(modal(false, "A"));
    expect(document.body.style.overflow).toBe("scroll");
  });

  it("keeps scrolling locked while another modal is still open", () => {
    const first = render(modal(true, "A"));
    const second = render(modal(true, "B"));

    second.rerender(modal(false, "B"));
    expect(document.body.style.overflow).toBe("hidden");

    first.rerender(modal(false, "A"));
    expect(document.body.style.overflow).toBe("unset");
  });

  it("keeps scrolling locked when a modal unmounts while another is open", () => {
    const first = render(modal(true, "A"));
    const second = render(modal(true, "B"));

    first.unmount();
    expect(document.body.style.overflow).toBe("hidden");
    second.unmount();
    expect(document.body.style.overflow).toBe("unset");
  });

  it("stays consistent after a close-everything and reopen cycle", () => {
    const a = render(modal(true, "A"));
    a.unmount();
    const b = render(modal(true, "B"));
    expect(document.body.style.overflow).toBe("hidden");
    b.unmount();
    expect(document.body.style.overflow).toBe("unset");
  });
});
