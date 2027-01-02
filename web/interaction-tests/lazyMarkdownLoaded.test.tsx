import { render } from "@testing-library/react";
import { createElement } from "react";
import { expect, it } from "vitest";

import { Markdown, MarkdownContent } from "../src/components/LazyMarkdown";
import { preloadMarkdown } from "../src/components/markdownLoader";

// A preloaded pipeline must render on the first commit: a Suspense fallback,
// even for a tick, holds the parsed text back ~300 ms and reflows the turn.
it("renders a preloaded markdown pipeline without its plain-text fallback", async () => {
  preloadMarkdown();
  await import("../src/components/Markdown");
  await new Promise((resolve) => setTimeout(resolve, 0));

  const { container } = render(createElement("div", null,
    createElement(Markdown, { text: "**bold** words" }),
    createElement(MarkdownContent, { text: "*soft* words" }),
  ));

  expect(container.querySelector(".md-plain")).toBeNull();
  expect(container.querySelector("strong")?.textContent).toBe("bold");
  expect(container.querySelector("em")?.textContent).toBe("soft");
});

it("renders leading dollar skills as icon chips after mentions while leaving prose paths plain", async () => {
  preloadMarkdown();
  await import("../src/components/Markdown");
  await new Promise((resolve) => setTimeout(resolve, 0));

  const { container } = render(createElement(MarkdownContent, {
    text: "@Ada @Alan $team/review $check please check web/src/app/page.tsx and $check later",
    leadingMentions: ["@Ada", "@Alan"],
    leadingSkills: ["$team/review", "$check"],
  }));

  const mentions = Array.from(container.querySelectorAll(".msg-mention")).map(el => el.textContent);
  const skills = Array.from(container.querySelectorAll(".msg-skill")).map(el => el.textContent);
  const skillIcons = container.querySelectorAll(".msg-skill svg");

  expect(mentions).toEqual(["@Ada", "@Alan"]);
  expect(skills).toEqual(["$team/review", "$check"]);
  expect(skillIcons.length).toBe(2);
  expect(container.textContent).toContain("web/src/app/page.tsx");
});

it("renders a leading /goal badge before skills and after leading mentions", async () => {
  preloadMarkdown();
  await import("../src/components/Markdown");
  await new Promise((resolve) => setTimeout(resolve, 0));

  const { container } = render(createElement(MarkdownContent, {
    text: "@Ada $team/review Fix CSV export",
    leadingMentions: ["@Ada"],
    leadingGoal: true,
    leadingSkills: ["$team/review"],
  }));

  expect(container.querySelector(".msg-goal")?.textContent).toBe("/goal");
  expect(container.querySelector(".msg-goal svg")).toBeTruthy();
  expect(container.querySelector(".msg-skill")?.textContent).toBe("$team/review");
  const text = container.textContent ?? "";
  expect(text.indexOf("@Ada")).toBeLessThan(text.indexOf("/goal"));
  expect(text.indexOf("/goal")).toBeLessThan(text.indexOf("$team/review"));
  expect(text.indexOf("$team/review")).toBeLessThan(text.indexOf("Fix CSV export"));
});

it("renders a leading /delegate badge before skills and after leading mentions", async () => {
  preloadMarkdown();
  await import("../src/components/Markdown");
  await new Promise((resolve) => setTimeout(resolve, 0));

  const { container } = render(createElement(MarkdownContent, {
    text: "$team/review Check CSV export",
    leadingDelegate: true,
    leadingSkills: ["$team/review"],
  }));

  expect(container.querySelector(".msg-delegate")?.textContent).toBe("/delegate");
  expect(container.querySelector(".msg-delegate svg")).toBeTruthy();
  expect(container.querySelector(".msg-skill")?.textContent).toBe("$team/review");
  const text = container.textContent ?? "";
  expect(text.indexOf("/delegate")).toBeLessThan(text.indexOf("$team/review"));
  expect(text.indexOf("$team/review")).toBeLessThan(text.indexOf("Check CSV export"));
});
