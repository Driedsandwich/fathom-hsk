import { HardhatUserConfig, subtask } from "hardhat/config";
import { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } from "hardhat/builtin-tasks/task-names";

subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD).setAction(async ({ solcVersion }, _, runSuper) => {
  if (solcVersion !== "0.8.26") return runSuper();
  return {
    compilerPath: require.resolve("solc/soljson.js"),
    isSolcJs: true,
    version: solcVersion,
    longVersion: require("solc").version(),
  };
});

const blockNumber = Number(process.env.HSK_FORK_BLOCK || 0x1d2601f);
if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) throw Error("Invalid HSK_FORK_BLOCK");

const config: HardhatUserConfig = {
  solidity: { version: "0.8.26", settings: { evmVersion: "shanghai", optimizer: { enabled: true, runs: 200 } } },
  defaultNetwork: "hardhat",
  networks: {
    hardhat: {
      chainId: 31337,
      accounts: [],
      hardfork: "cancun",
      chains: { 177: { hardforkHistory: { cancun: 0 } } },
      forking: { url: "https://mainnet.hsk.xyz", blockNumber },
    },
  },
  mocha: { timeout: 240000 },
};
export default config;
