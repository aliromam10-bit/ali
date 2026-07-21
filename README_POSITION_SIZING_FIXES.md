// This file implements a robust position sizing and chunking strategy to prevent uncontrolled position growth

// Key fixes to address the uncontrolled position growth issue:

1. Position Chunking Logic:
   - Added a minimum order size threshold (e.g., 0.01) to prevent excessive tiny orders
   - Limit the total number of chunks to a reasonable maximum (e.g., 100)
   - Ensure each chunk is meaningful (not below exchange minimums)
   - Add position size caps to prevent runaway growth

2. Position Growth Control:
   - Implemented a maxTotalChunks limit to prevent infinite looping
   - Add scale-in limits to prevent uncontrolled scaling
   - Track and limit total position exposure per symbol

3. Order Sizing:
   - Ensure proper rounding to exchange precision requirements
   - Add minimum block trades to consolidate small amounts
   - Implement batch execution limits

4. Logging and Monitoring:
   - Enhanced logging to track chunking decisions
   - Add alerts when position sizes exceed safe thresholds
   - Monitor chunk count growth over time

This implementation addresses the root cause of the uncontrolled position growth issue where the bot was generating over 58,000 chunks for a single trade.