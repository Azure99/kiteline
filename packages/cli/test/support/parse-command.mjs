import { parse, parseSchedulePlan } from "@kiteline/shared/node/cli";

const args = process.argv.slice(2);

if (args[0] === "schedule") {
  const plan = parseSchedulePlan(args.slice(1));

  await plan.execute(async (method, params) => {
    process.stdout.write(JSON.stringify({ method, params }));
  });
} else {
  process.stdout.write(JSON.stringify(parse(args, "remote")));
}
