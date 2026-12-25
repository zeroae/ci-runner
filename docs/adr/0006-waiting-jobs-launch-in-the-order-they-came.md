# Waiting jobs launch in the order they came

Status: Accepted

A job that found its capacity's vCPU budget full used to be checked again on its own every 60 seconds, and launched if its vCPUs were free at that moment. Nothing kept free vCPUs for a job that had waited longer, so on a busy capacity the small jobs took them two at a time and a large job hardly ever saw enough at once. On 2026-12-25, over four hours, a waiting `ci-cpu-8` job was overtaken by later jobs worth 50 vCPUs in the median and 360 at worst, and one waited 29 minutes.

Each capacity now has a **waiting line**. A job launches only when the budget has room for it and for every job of its capacity that came before it. The copies of the launcher share the line through a DynamoDB table, since each job is handled by whichever copy receives its message, and SQS can't show what else is waiting. Two kinds of job don't keep their turn: one larger than the whole budget, which never launches (#83), takes no place, and a service job that GitHub holds back goes to the end of the line.

The cost is that small jobs wait longer when a capacity is full. In 100 simulated runs of 8 pull requests at once at 128 EC2 Spot vCPUs, the median wait of a `ci-cpu-2` job rose from 3 to 9 minutes, while the longest wait of any job fell from 23 to 15. A pull request is done when its last job is, so the longest wait is the one that counts.

A job keeps its place while it launches, and it counts for every other job until its machine is listed. The old check missed such launches, for minutes in the case of a service job (#81). In the same runs, the runners held up to 272 vCPUs at once under the old check; the line keeps to the budget. The budget stays soft all the same, because the table has no lock: two jobs checked within the same few milliseconds can both take the last vCPUs.

The line is not needed to launch. If the table can't be reached, the launcher goes on as it did before.

## Considered Options

- **Keep some vCPUs free for large jobs.** Rejected: they stand idle whenever no large job waits, and a few large jobs still starve each other's successors.
- **Let small jobs overtake for the first few minutes.** Rejected: in the same runs, a grace of 5 minutes shortened the mean wait by 7% but not the longest one, 10 minutes lengthened the longest by 3 minutes, and it adds a number to tune.
- **An SQS FIFO queue.** Rejected: a message that waits holds up all of its group, also the jobs that need no launch, and one job's checks can't be delayed on their own.
- **One launcher at a time.** Rejected: it would see every job in turn, but launches take seconds each, and a service job holds the launcher for minutes.
