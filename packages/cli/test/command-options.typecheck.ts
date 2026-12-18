import { commands } from "@kiteline/shared/node/cli";

type CommandOption =
  | (typeof commands)[number]["options"][number]
  | (typeof commands)[number]["target"]["options"]["remote"][number];

const session: CommandOption = "session";
// @ts-expect-error Command options must come from the declared option names.
const misspelled: CommandOption = "sessoin";

void session;
void misspelled;
