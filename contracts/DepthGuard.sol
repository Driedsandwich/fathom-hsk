// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IERC20 {
    function balanceOf(address who) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256);
}

contract DepthGuard {
    address public immutable owner;
    address public immutable agent;
    ISwapRouter02 public immutable router;
    address[2] public assets;
    mapping(address => uint256) public perSwap;
    mapping(address => uint256) public perDay;
    mapping(address => mapping(uint256 => uint256)) public spent;
    mapping(address => uint256) public managed;
    bool public paused = true;
    bool private entered;

    event Executed(bytes32 indexed decisionHash, address indexed assetIn, address indexed assetOut,
                   uint256 amountIn, uint256 amountOut);

    modifier onlyOwner() {
        require(msg.sender == owner, "OWNER");
        _;
    }
    modifier locked() {
        require(!entered, "REENTRY");
        entered = true;
        _;
        entered = false;
    }

    constructor(address agent_, address router_) {
        require(agent_ != address(0) && agent_ != msg.sender && router_.code.length > 0, "SETUP");
        owner = msg.sender;
        agent = agent_;
        router = ISwapRouter02(router_);
    }

    function setConfig(address[2] calldata pair, uint256[2] calldata singleCaps,
                       uint256[2] calldata dailyCaps) external onlyOwner locked {
        require(pair[0] != pair[1] && pair[0].code.length > 0 && pair[1].code.length > 0, "PAIR");
        assets = pair;
        for (uint256 i; i < 2; ++i) {
            perSwap[pair[i]] = singleCaps[i];
            perDay[pair[i]] = dailyCaps[i];
        }
    }

    function setPaused(bool value) external onlyOwner locked { paused = value; }

    // Accept both standard boolean returns and legacy ERC20s with no return data.
    function tokenCall(address token, bytes memory data) private {
        (bool ok, bytes memory result) = token.call(data);
        require(ok && (result.length == 0 || abi.decode(result, (bool))), "TOKEN_CALL");
    }

    function deposit(address token, uint256 amount) external onlyOwner locked {
        require(token == assets[0] || token == assets[1], "ASSET");
        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        tokenCall(token, abi.encodeCall(IERC20.transferFrom, (owner, address(this), amount)));
        managed[token] += IERC20(token).balanceOf(address(this)) - beforeBalance;
    }

    function withdraw(address token, uint256 amount) external onlyOwner locked {
        managed[token] -= amount;
        tokenCall(token, abi.encodeCall(IERC20.transfer, (owner, amount)));
    }

    function swapExactInputSingle(address assetIn, address assetOut, uint24 fee, uint256 amountIn,
                                  uint256 amountOutMinimum, bytes32 decisionHash)
        external locked returns (uint256 amountOut)
    {
        require(msg.sender == agent, "AGENT");
        require(!paused, "PAUSED");
        require((assetIn == assets[0] && assetOut == assets[1]) ||
                (assetIn == assets[1] && assetOut == assets[0]), "PAIR");
        require(amountOutMinimum > 0, "ZERO_MIN");
        require(amountIn > 0 && amountIn <= perSwap[assetIn], "SINGLE_CAP");
        uint256 day = block.timestamp / 1 days;
        spent[assetIn][day] += amountIn;
        require(spent[assetIn][day] <= perDay[assetIn], "DAILY_CAP");
        require(amountIn <= managed[assetIn], "DEPOSIT");
        managed[assetIn] -= amountIn;
        uint256 beforeIn = IERC20(assetIn).balanceOf(address(this));
        uint256 beforeOut = IERC20(assetOut).balanceOf(address(this));
        tokenCall(assetIn, abi.encodeCall(IERC20.approve, (address(router), amountIn)));
        router.exactInputSingle(ISwapRouter02.ExactInputSingleParams(
            assetIn, assetOut, fee, address(this), amountIn, amountOutMinimum, 0
        ));
        tokenCall(assetIn, abi.encodeCall(IERC20.approve, (address(router), 0)));
        require(beforeIn - IERC20(assetIn).balanceOf(address(this)) == amountIn, "PARTIAL");
        amountOut = IERC20(assetOut).balanceOf(address(this)) - beforeOut;
        require(amountOut >= amountOutMinimum, "OUTPUT");
        managed[assetOut] += amountOut;
        emit Executed(decisionHash, assetIn, assetOut, amountIn, amountOut);
    }
}
