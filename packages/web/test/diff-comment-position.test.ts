import { expect, test } from "vitest";
import { diffCommentButtonTop } from "../src/git/diff-comment";

const viewport = { top: 100, bottom: 500 };
const buttonHeight = 44;

test.each([
  { name: "ordinary line", selected: { top: 200, bottom: 220 }, hasNextRow: true, top: 220 },
  { name: "wrapped line", selected: { top: 200, bottom: 340 }, hasNextRow: true, top: 340 },
  { name: "first line", selected: { top: 100, bottom: 120 }, hasNextRow: true, top: 120 },
  { name: "last line", selected: { top: 420, bottom: 440 }, hasNextRow: false, top: 376 },
  {
    name: "next row below the viewport",
    selected: { top: 450, bottom: 480 },
    hasNextRow: true,
    top: 406,
  },
  {
    name: "a selected block taller than the viewport",
    selected: { top: 50, bottom: 600 },
    hasNextRow: true,
    top: 600,
  },
  {
    name: "neither adjacent side has room for a whole button",
    selected: { top: 120, bottom: 480 },
    hasNextRow: true,
    top: 480,
  },
  {
    name: "last block with no room above it",
    selected: { top: 120, bottom: 480 },
    hasNextRow: false,
    top: 76,
  },
])(
  "the $name keeps the comment button outside the selected block",
  ({ selected, hasNextRow, top }) => {
    const actual = diffCommentButtonTop({
      selected,
      nextRowTop: hasNextRow ? selected.bottom : undefined,
      previousRowBottom: selected.top,
      viewport,
      buttonHeight,
    });

    expect(actual).toBe(top);
    expect(actual >= selected.bottom || actual + buttonHeight <= selected.top).toBe(true);
  },
);

test("feedback between diff rows keeps the entry on the next diff row", () => {
  expect(
    diffCommentButtonTop({
      selected: { top: 200, bottom: 220 },
      nextRowTop: 300,
      previousRowBottom: 200,
      viewport,
      buttonHeight,
    }),
  ).toBe(300);
});
