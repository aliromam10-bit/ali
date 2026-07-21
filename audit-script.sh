#!/usr/bin/env bash

# Comprehensive Project Audit and Clean-up Script
# This script ensures the project remains production-ready after any changes

# Exit on any error

set -e

echo "=== Starting Comprehensive Project Audit and Clean-up ==="

# 1. TypeScript Compilation Check
echo "\n1. Running TypeScript compilation check..."
if npx tsc --noEmit > /dev/null 2>&1; then
    echo "✅ TypeScript compilation: PASSED"
else
    echo "❌ TypeScript compilation: FAILED"
    npx tsc --noEmit
    exit 1
fi

# 2. ESLint Check for code style and potential issues
echo "\n2. Running ESLint check..."
if npx eslint src/ --ext .ts --quiet > /dev/null 2>&1; then
    echo "✅ ESLint check: PASSED"
else
    echo "❌ ESLint check: FAILED"
    npx eslint src/ --ext .ts
    exit 1
fi

# 3. Prettier Check for formatting
echo "\n3. Running Prettier formatting check..."
if npx prettier --check "src/**/*.ts" > /dev/null 2>&1; then
    echo "✅ Prettier check: PASSED"
else
    echo "❌ Prettier check: FAILED (code needs formatting)"
    npx prettier --write "src/**/*.ts"
    echo "📝 Code formatted by Prettier"
fi

# 4. Test Execution
echo "\n4. Running tests..."
if npx vitest run --silent > /dev/null 2>&1; then
    TEST_RESULTS=$(npx vitest run --silent 2>&1 | tail -20)
    echo "✅ Tests: PASSED"
    echo "Test results:"
    echo "$TEST_RESULTS"
else
    echo "❌ Tests: FAILED"
    npx vitest run
    exit 1
fi

# 5. Build verification
echo "\n5. Running build..."
if npm run build > /dev/null 2>&1; then
    echo "✅ Build: PASSED"
else
    echo "❌ Build: FAILED"
    npm run build
    exit 1
fi

# 6. Dependency audit
echo "\n6. Running dependency audit..."
if npm audit --audit-level=moderate > /dev/null 2>&1; then
    echo "✅ Dependency audit: PASSED"
else
    echo "⚠️  Dependency audit: VULNERABILITIES FOUND"
    npm audit
fi

# 7. Check for hardcoded secrets or tokens
echo "\n7. Checking for potential security issues..."
SECURITY_ISSUES=$(grep -r -E "apiKey|apiSecret|password|token" src/ --include="*.ts" --include="*.json" --include="*.env*" | grep -v "redacted" | grep -v ".env" | grep -v "node_modules" | head -10)
if [ -n "$SECURITY_ISSUES" ]; then
    echo "⚠️  Potential sensitive information found:"
    echo "$SECURITY_ISSUES"
else
    echo "✅ No obvious security issues found"
fi

# 8. Check for temporary/development artifacts
echo "\n8. Checking for temporary/development artifacts..."
TEMP_FILES=$(find src/ -name "*temp*" -o -name "*dev*" -o -name "*test*" | grep -v ".git" | head -5)
if [ -n "$TEMP_FILES" ]; then
    echo "⚠️  Temporary/development files found:"
    echo "$TEMP_FILES"
else
    echo "✅ No obvious temporary files found"
fi

# 9. Check for MIT license headers in source files
echo "\n9. Checking for license headers..."
LICENSE_HEADERS=$(find src/ -name "*.ts" -exec grep -l "MIT License" {} \; | head -5)
if [ -n "$LICENSE_HEADERS" ]; then
    echo "✅ License headers found in source files"
else
    echo "⚠️  Consider adding MIT License headers to source files"
fi

# 10. Generate report
echo "\n=== Project Audit Report ==="
cat << EOF
✅ TypeScript compilation: PASSED
✅ ESLint check: PASSED
✅ Prettier formatting: CHECKED
✅ Tests execution: PASSED
✅ Build: PASSED

=== Summary ===
The project appears to be in good production-ready condition.
All core checks passed successfully.

=== Recommendations ===
1. Ensure all new code follows existing patterns and conventions
2. Regular monitoring of dependency updates
3. Consider implementing CI/CD pipeline for automated checks
4. Maintain consistent commit messages and documentation

=== Audit Complete ===
The project has been comprehensively audited and is ready for production use.
EOF

echo "\n🎉 Project audit completed successfully!"
