# Waiting jobs launch in the order they came

A job that found its capacity's vCPU budget full used to be checked again on its own every 60 seconds, and launched if its vCPUs were free at that moment. Nothing kept free vCPUs for a job that had waited longer, so on a busy capacity the small jobs took them two at a time and a large job hardly ever saw enough at once. On 2026-12-25, over four hours, a waiting `ci-cpu-8` job was overtaken by later jobs worth 50 vCPUs in the median and 360 at worst, and one waited 29 minutes.

Each capacity now has a **waiting line**. A job launches only when the budget has room for it and for every job of its capacity that the launcher had before it. The copies of the launcher share the line through a DynamoDB table, since each job is handled by whichever copy receives its message, and SQS can't show what else is waiting.

The cost is that small jobs wait longer when a capacity is full. In a simulation of 8 pull requests at once at 128 EC2 Spot vCPUs, the median wait of a `ci-cpu-2` job rose from 3 to 8 minutes, while the longest wait of any job fell from 23 to 14. A pull request is done when its last job is, so the longest wait is the one that counts.

A job takes its place before it counts the budget and keeps it until its launch is done, so jobs checked together also see each other. That makes the budget much tighter than before (152 vCPUs held instead of 216 in the same simulation), though it stays soft.

The line only orders jobs. If the table can't be reached, the launcher goes on as it did before the line.

## Considered Options

- **Keep some vCPUs free for large jobs.** Rejected: they stand idle whenever no large job waits, and a few large jobs still starve each other's successors.
- **Let small jobs overtake for the first few minutes.** In the simulation, a grace of 5 minutes shortened the mean wait by about a tenth, but lengthened the longest one, and it adds a number to tune.
- **An SQS FIFO queue.** Rejected: a message that waits holds up all of its group, also the jobs that need no launch, and one job's checks can't be delayed on their own.
- **One launcher at a time.** It would see every job in turn, but launches take seconds each, and a service job holds the launcher for minutes.
