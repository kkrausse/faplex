import { homedir } from "node:os";

/** This machine's faplex state: tags, last pick, run files, sockets, logs. */
export const STATE_DIR = `${homedir()}/.local/state/faplex`;
