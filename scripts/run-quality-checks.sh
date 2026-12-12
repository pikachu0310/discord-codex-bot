#!/bin/sh

# Common quality check script for git hooks
# Runs format, lint, type check, and tests
# Uses quiet versions to minimize token usage

# Function to run a check and handle errors
run_check() {
    local check_name="$1"
    local command="$2"
    local error_message="$3"
    
    echo "$check_name"
    if ! $command; then
        echo "$error_message"
        return 1
    fi
    return 0
}

# Function to run all quality checks
run_all_checks() {
    local mode="${1:-check}"  # Default to check mode
    
    echo "🔍 Running quality checks..."
    
    if [ "$mode" = "fix" ]; then
        run_check "📝 Formatting..." "deno task fmt:quiet" "❌ Format failed!" || return 1
    fi
    run_check "📝 Checking format..." "deno task fmt:quiet --check" "❌ Run deno fmt and stage the changes." || return 1

    # Run linter
    if ! run_check "🧹 Running linter..." "deno task lint:quiet" "❌ Lint check failed! Run 'deno lint' で詳細を確認してください。"; then
        return 1
    fi
    
    # Run type check
    if ! run_check "🔎 Running type check..." "deno task check:quiet" "❌ Type check failed! Run 'deno check' で詳細を確認してください。"; then
        return 1
    fi
    
    # Run tests
    # Tests create temporary Git repositories. Do not pass the caller's index.
    if ! (
        unset $(git rev-parse --local-env-vars)
        run_check "🧪 Running tests..." "deno task test:quiet" "❌ Run deno task test for details."
    ); then
        return 1
    fi
    
    echo "✅ All quality checks passed!"
    return 0
}

# If script is being sourced, don't run anything
# If script is being executed directly, run the checks
if [ "${0##*/}" = "run-quality-checks.sh" ]; then
    run_all_checks "$@"
    exit $?
fi
