/* SPDX-License-Identifier: GPL-2.0 */
/*
 * tp_taskmgr.bpf.c — Companion kernel tracepoint observer for Linux Default runs.
 * Collects observed wakeups, CPU dispatches, and migrations for registered
 * linux-default cgroup IDs without requiring sched_ext to be loaded.
 */

#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include "scx_common.h"

char _license[] SEC("license") = "GPL";

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 4096);
    __type(key, u64);
    __type(value, u32);
} default_cgroup_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 4096);
    __type(key, u64);
    __type(value, struct run_stats);
} default_stats_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 16384);
    __type(key, u32);
    __type(value, u64);
} pid_last_run_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 16384);
    __type(key, u32);
    __type(value, u64);
} pid_wakeup_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __uint(max_entries, 16384);
    __type(key, u32);
    __type(value, u64);
} pid_cgroup_map SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 256 * 1024);
} default_events_rb SEC(".maps");

static __always_inline void emit_tp_event(
    u64 cgroup_id,
    u32 pid,
    u32 cpu,
    u32 prev_cpu,
    u32 event_type,
    u64 v1,
    u64 v2
) {
    struct scx_telemetry_event *evt = bpf_ringbuf_reserve(&default_events_rb, sizeof(*evt), 0);
    if (!evt) {
        struct run_stats *st = bpf_map_lookup_elem(&default_stats_map, &cgroup_id);
        if (st) {
            __sync_fetch_and_add(&st->dropped_events, 1);
        }
        return;
    }
    evt->timestamp_ns = bpf_ktime_get_ns();
    evt->cgroup_id = cgroup_id;
    evt->pid = pid;
    evt->cpu = cpu;
    evt->prev_cpu = prev_cpu;
    evt->policy_id = POLICY_LINUX_DEFAULT;
    evt->event_type = event_type;
    evt->reserved = 0;
    evt->value1 = v1;
    evt->value2 = v2;
    bpf_ringbuf_submit(evt, 0);
}

SEC("tracepoint/sched/sched_wakeup")
int handle_sched_wakeup(struct trace_event_raw_sched_wakeup_template *ctx) {
    u32 pid = ctx->pid;
    u64 *cgid_ptr = bpf_map_lookup_elem(&pid_cgroup_map, &pid);
    if (!cgid_ptr) {
        return 0;
    }
    u64 cgid = *cgid_ptr;
    u32 *enabled = bpf_map_lookup_elem(&default_cgroup_map, &cgid);
    if (!enabled || !*enabled) {
        return 0;
    }

    u64 now = bpf_ktime_get_ns();
    bpf_map_update_elem(&pid_wakeup_map, &pid, &now, BPF_ANY);

    struct run_stats *st = bpf_map_lookup_elem(&default_stats_map, &cgid);
    if (st) {
        __sync_fetch_and_add(&st->wakeups, 1);
    }

    emit_tp_event(cgid, pid, (u32)ctx->target_cpu, (u32)bpf_get_smp_processor_id(),
                  EVT_WAKEUP, now, 0);
    return 0;
}

SEC("tracepoint/sched/sched_switch")
int handle_sched_switch(struct trace_event_raw_sched_switch *ctx) {
    u64 now = bpf_ktime_get_ns();
    u32 cpu = (u32)bpf_get_smp_processor_id();

    /* Track outgoing task CPU execution */
    u32 prev_pid = ctx->prev_pid;
    u64 *prev_cgid = bpf_map_lookup_elem(&pid_cgroup_map, &prev_pid);
    if (prev_cgid) {
        u64 *start_ns = bpf_map_lookup_elem(&pid_last_run_map, &prev_pid);
        if (start_ns && now > *start_ns) {
            struct run_stats *pst = bpf_map_lookup_elem(&default_stats_map, prev_cgid);
            if (pst) {
                __sync_fetch_and_add(&pst->cpu_time_ns, now - *start_ns);
            }
        }
    }

    /* Track incoming task dispatch */
    u32 next_pid = ctx->next_pid;
    u64 cgid = bpf_get_current_cgroup_id();
    u32 *enabled = bpf_map_lookup_elem(&default_cgroup_map, &cgid);
    if (!enabled || !*enabled) {
        u64 *mapped = bpf_map_lookup_elem(&pid_cgroup_map, &next_pid);
        if (!mapped) {
            return 0;
        }
        cgid = *mapped;
        enabled = bpf_map_lookup_elem(&default_cgroup_map, &cgid);
        if (!enabled || !*enabled) {
            return 0;
        }
    } else {
        bpf_map_update_elem(&pid_cgroup_map, &next_pid, &cgid, BPF_ANY);
    }

    bpf_map_update_elem(&pid_last_run_map, &next_pid, &now, BPF_ANY);
    struct run_stats *nst = bpf_map_lookup_elem(&default_stats_map, &cgid);
    if (nst) {
        __sync_fetch_and_add(&nst->dispatches, 1);
        u64 *w_ns = bpf_map_lookup_elem(&pid_wakeup_map, &next_pid);
        if (w_ns && now > *w_ns) {
            __sync_fetch_and_add(&nst->wait_time_ns, now - *w_ns);
            bpf_map_delete_elem(&pid_wakeup_map, &next_pid);
        }
        nst->last_cpu = cpu;
    }

    emit_tp_event(cgid, next_pid, cpu, cpu, EVT_DISPATCH, now, 0);
    return 0;
}

SEC("tracepoint/sched/sched_migrate_task")
int handle_sched_migrate(struct trace_event_raw_sched_migrate_task *ctx) {
    u32 pid = ctx->pid;
    u64 *cgid_ptr = bpf_map_lookup_elem(&pid_cgroup_map, &pid);
    if (!cgid_ptr) {
        return 0;
    }
    u64 cgid = *cgid_ptr;
    u32 *enabled = bpf_map_lookup_elem(&default_cgroup_map, &cgid);
    if (!enabled || !*enabled) {
        return 0;
    }

    struct run_stats *st = bpf_map_lookup_elem(&default_stats_map, &cgid);
    if (st) {
        __sync_fetch_and_add(&st->migrations, 1);
    }

    emit_tp_event(cgid, pid, (u32)ctx->dest_cpu, (u32)ctx->orig_cpu,
                  EVT_MIGRATION, (u64)ctx->orig_cpu, (u64)ctx->dest_cpu);
    return 0;
}
