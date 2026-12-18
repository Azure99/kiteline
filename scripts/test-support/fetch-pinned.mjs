import { fetchPinned } from "../release-inputs.mjs";

const { input, target } = JSON.parse(process.argv[2]);

fetchPinned(input, target);
