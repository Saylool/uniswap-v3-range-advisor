// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * Minimal ERC-20 for the Base Sepolia demo only.
 *
 * This is deliberately NOT a production token: anyone may mint arbitrary
 * test balances. There is no owner, admin, fee, blacklist, transfer tax, or
 * other hidden privilege. Do not deploy or use it on a production network.
 */
abstract contract DemoToken {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "DemoToken: insufficient allowance");
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
            emit Approval(from, msg.sender, allowance[from][msg.sender]);
        }
        _transfer(from, to, amount);
        return true;
    }

    /** Open faucet-style mint for Base Sepolia demo use only. */
    function mint(address to, uint256 amount) external {
        require(to != address(0), "DemoToken: mint to zero address");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(to != address(0), "DemoToken: transfer to zero address");
        uint256 fromBalance = balanceOf[from];
        require(fromBalance >= amount, "DemoToken: insufficient balance");
        unchecked {
            balanceOf[from] = fromBalance - amount;
        }
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/** 18-decimal demo ERC-20; it is not the canonical wrapped native WETH. */
contract DemoWETH is DemoToken {
    constructor() DemoToken("Demo Wrapped Ether", "dWETH", 18) {}
}

/** 6-decimal demo ERC-20; it is not USDC and has no issuer controls. */
contract DemoUSDC is DemoToken {
    constructor() DemoToken("Demo USD Coin", "dUSDC", 6) {}
}
