#ifndef __SCX_TASKMGR_COMMON_H
#define __SCX_TASKMGR_COMMON_H

#ifdef __VMLINUX_H__
typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;
typedef long long s64;
#else
#include <stdint.h>
typedef uint8_t u8;
typedef uint32_t u32;
typedef uint64_t u64;
typedef int64_t s64;
#endif

#define POLICY_LINUX_DEFAULT 0
#define POLICY_FIFO          1
#define POLICY_SJF           2
#define POLICY_RR            3
#define POLICY_IDLE          4

#define FIFO_DSQ_ID          1
#define SJF_DSQ_ID           2
#define RR_DSQ_ID            3
#define IDLE_DSQ_ID          4

#define FIFO_SLICE_NS        (20ULL * 1000ULL * 1000ULL)
#define SJF_INIT_BURST_NS    (10ULL * 1000ULL * 1000ULL)
#define SJF_MAX_SLICE_NS     (20ULL * 1000ULL * 1000ULL)
#define SJF_AGING_WAIT_NS    (250ULL * 1000ULL * 1000ULL)
#define RR_SLICE_NS          (5ULL * 1000ULL * 1000ULL)
#define IDLE_SLICE_NS        (1ULL * 1000ULL * 1000ULL)

#define MAX_CPUS             128

enum scx_event_type {
    EVT_WAKEUP        = 1,
    EVT_DISPATCH      = 2,
    EVT_SLICE_EXPIRED = 3,
    EVT_MIGRATION     = 4,
    EVT_SJF_UPDATE    = 5,
    EVT_AGING_BOOST   = 6,
    EVT_IDLE_DISPATCH = 7,
    EVT_IDLE_YIELD    = 8,
    EVT_SCHED_LOST    = 9,
};

struct cgroup_policy_cfg {
    u32 policy_id;
    u32 active;
    u64 run_id_hash;
};

struct run_stats {
    u64 cpu_time_ns;
    u64 wait_time_ns;
    u64 dispatches;
    u64 migrations;
    u64 wakeups;
    u64 dropped_events;
    u64 last_est_burst_ns;
    u32 active_queued;
    u32 last_cpu;
};

struct scx_telemetry_event {
    u64 timestamp_ns;
    u64 cgroup_id;
    u32 pid;
    u32 cpu;
    u32 prev_cpu;
    u32 policy_id;
    u32 event_type;
    u32 reserved;
    u64 value1;
    u64 value2;
};

#endif /* __SCX_TASKMGR_COMMON_H */
