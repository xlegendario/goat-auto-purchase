export const CONFIG = {
  BACKEND_URL: "https://goat-auto-purchase.onrender.com",
  // true: walk through everything, but buy nothing and place no offers.
  DRY_RUN: false
};

// Which runner a browser is gets chosen once in the popup and is kept in
// chrome.storage, never in this file, so an update of this folder cannot put
// one account's work on the other (same as the StockX runner).
export const RUNNER_PROFILES = {
  "main-account": {
    label: "MAIN account (snrkickz)",
    RUNNER_NAME: "snrkickz-resell-runner",
    ACCOUNT_GROUP_KEY: "main-account"
  },
  "sneakerask-runner": {
    label: "SneakerAsk",
    RUNNER_NAME: "sneakerask-runner",
    ACCOUNT_GROUP_KEY: "sneakerask-runner"
  }
};
