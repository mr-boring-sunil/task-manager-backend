/*
 * taskmgr-scxd.c — Narrow Privileged Local Daemon for Raspberry Pi Task Manager
 *
 * Responsibilities:
 *   1. Verify kernel, architecture, BTF, cgroup v2, and sched_ext readiness.
 *   2. Load scx_taskmgr.bpf.o (partial-switch sched_ext) & tp_taskmgr.bpf.o.
 *   3. Create dedicated cgroup v2 per run, register custom policy before exec,
 *      drop privileges to unprivileged runner user, and supervise workload PID/exit.
 *   4. Monitor sched_ext detachment, stop affected custom runs, and retain outputs.
 *   5. Serve bounded telemetry & lifecycle commands over a restricted Unix socket.
 */

#include <arpa/inet.h>
#include <bpf/bpf.h>
#include <bpf/libbpf.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <pthread.h>
#include <pwd.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <sched.h>

#include "scx_common.h"

#ifndef SCHED_OTHER
#define SCHED_OTHER 0
#endif
#ifndef SCHED_EXT
#define SCHED_EXT 7
#endif

struct exec_error_info {
    int err_no;
    char stage[32];
};

#define DEFAULT_SOCK_PATH "/run/task-manager/scxd.sock"
#define CGROUP_ROOT       "/sys/fs/cgroup/taskmgr.slice"
#define MAX_RUNS          256
#define MAX_EVENTS_PER_RUN 200

struct timeline_entry {
    u64 timestamp_ns;
    u32 pid;
    u32 cpu;
    u32 prev_cpu;
    u32 policy_id;
    u32 event_type;
    u64 value1;
    u64 value2;
};

struct supervised_run {
    bool in_use;
    char run_id[96];
    char cgroup_path[256];
    char output_dir[512];
    u64 cgroup_id;
    u32 policy_id;
    pid_t pid;
    bool active;
    bool exited;
    bool stop_requested;
    bool scheduler_lost;
    int exit_code;
    int exit_signal;
    char failure_reason[256];
    struct timeline_entry events[MAX_EVENTS_PER_RUN];
    size_t event_head;
    size_t event_count;
    u64 local_dropped;
};

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static volatile sig_atomic_t g_running = 1;

static struct supervised_run g_runs[MAX_RUNS];
static char g_sock_path[256] = DEFAULT_SOCK_PATH;
static char g_runner_user[64] = "taskmgr-runner";
static char g_backend_group[64] = "task-manager";
static char g_bpf_dir[512] = "/opt/task-manager/backend/native/scx_taskmgr";

/* BPF state */
static struct bpf_object *g_scx_obj = NULL;
static struct bpf_link *g_scx_link = NULL;
static int g_cgroup_policy_fd = -1;
static int g_scx_stats_fd = -1;
static struct ring_buffer *g_scx_rb = NULL;

static struct bpf_object *g_tp_obj = NULL;
static struct bpf_link *g_tp_links[8] = {NULL};
static int g_tp_link_count = 0;
static int g_tp_cgroup_fd = -1;
static int g_tp_pid_cgroup_fd = -1;
static int g_tp_stats_fd = -1;
static struct ring_buffer *g_tp_rb = NULL;

static bool g_sched_ext_available = false;
static bool g_sched_ext_attached = false;
static bool g_tracepoints_available = false;
static char g_readiness_reason[256] = "Initializing";
static char g_kernel_release[128] = "";
static char g_arch[64] = "";
static bool g_btf_available = false;
static bool g_cgroup_v2_available = false;

static void handle_sig(int sig) {
    (void)sig;
    g_running = 0;
}

static u64 fnv1a_hash(const char *s) {
    u64 h = 14695981039346656037ULL;
    while (*s) {
        h ^= (unsigned char)*s++;
        h *= 1099511628211ULL;
    }
    return h;
}

static int parse_kernel_version(const char *rel, int *major, int *minor) {
    *major = 0;
    *minor = 0;
    return sscanf(rel, "%d.%d", major, minor) == 2 ? 0 : -1;
}

static bool file_exists(const char *path) {
    return access(path, F_OK) == 0;
}

static bool read_file_str(const char *path, char *buf, size_t len) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return false;
    ssize_t n = read(fd, buf, len - 1);
    close(fd);
    if (n <= 0) return false;
    buf[n] = '\0';
    char *nl = strchr(buf, '\n');
    if (nl) *nl = '\0';
    return true;
}

static bool write_file_str(const char *path, const char *val) {
    int fd = open(path, O_WRONLY);
    if (fd < 0) return false;
    size_t len = strlen(val);
    ssize_t n = write(fd, val, len);
    close(fd);
    return n == (ssize_t)len;
}

static void json_escape(const char *src, char *dst, size_t dst_len) {
    size_t j = 0;
    for (size_t i = 0; src && src[i] && j + 4 < dst_len; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c == '"' || c == '\\') {
            dst[j++] = '\\';
            dst[j++] = (char)c;
        } else if (c == '\n') {
            dst[j++] = '\\';
            dst[j++] = 'n';
        } else if (c == '\r') {
            dst[j++] = '\\';
            dst[j++] = 'r';
        } else if (c < 0x20) {
            continue;
        } else {
            dst[j++] = (char)c;
        }
    }
    dst[j] = '\0';
}

/* Simple JSON field extractors for trusted local RPC */
static bool json_get_string(const char *json, const char *key, char *out, size_t out_len) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p++;
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p != '"') return false;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_len) {
        if (*p == '\\' && *(p + 1)) p++;
        out[i++] = *p++;
    }
    out[i] = '\0';
    return *p == '"';
}

static bool json_get_int(const char *json, const char *key, int *out) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p++;
    while (*p && isspace((unsigned char)*p)) p++;
    if (!isdigit((unsigned char)*p) && *p != '-') return false;
    *out = atoi(p);
    return true;
}

static void record_run_event_locked(struct supervised_run *r, const struct scx_telemetry_event *evt) {
    size_t idx;
    if (r->event_count < MAX_EVENTS_PER_RUN) {
        idx = (r->event_head + r->event_count) % MAX_EVENTS_PER_RUN;
        r->event_count++;
    } else {
        idx = r->event_head;
        r->event_head = (r->event_head + 1) % MAX_EVENTS_PER_RUN;
        r->local_dropped++;
    }
    r->events[idx].timestamp_ns = evt->timestamp_ns;
    r->events[idx].pid = evt->pid;
    r->events[idx].cpu = evt->cpu;
    r->events[idx].prev_cpu = evt->prev_cpu;
    r->events[idx].policy_id = evt->policy_id;
    r->events[idx].event_type = evt->event_type;
    r->events[idx].value1 = evt->value1;
    r->events[idx].value2 = evt->value2;
}

static void kill_run_cgroup(struct supervised_run *r) {
    char kill_path[300];
    snprintf(kill_path, sizeof(kill_path), "%s/cgroup.kill", r->cgroup_path);
    if (write_file_str(kill_path, "1")) {
        return;
    }

    char procs_path[300];
    snprintf(procs_path, sizeof(procs_path), "%s/cgroup.procs", r->cgroup_path);
    FILE *fp = fopen(procs_path, "r");
    if (fp) {
        pid_t p;
        while (fscanf(fp, "%d", &p) == 1) {
            if (p > 1) kill(p, SIGTERM);
        }
        fclose(fp);
        usleep(150000);
        fp = fopen(procs_path, "r");
        if (fp) {
            while (fscanf(fp, "%d", &p) == 1) {
                if (p > 1) kill(p, SIGKILL);
            }
            fclose(fp);
        }
    } else if (r->pid > 1) {
        kill(-r->pid, SIGTERM);
        usleep(150000);
        kill(-r->pid, SIGKILL);
    }
}

static void handle_sched_ext_detached_locked(const char *reason) {
    if (!g_sched_ext_attached) return;
    g_sched_ext_attached = false;
    g_sched_ext_available = false;
    snprintf(g_readiness_reason, sizeof(g_readiness_reason), "%s", reason);

    for (int i = 0; i < MAX_RUNS; i++) {
        struct supervised_run *r = &g_runs[i];
        if (!r->in_use || !r->active || r->policy_id == POLICY_LINUX_DEFAULT) {
            continue;
        }
        r->scheduler_lost = true;
        snprintf(r->failure_reason, sizeof(r->failure_reason), "%s", reason);
        kill_run_cgroup(r);
    }
}

static int on_bpf_event(void *ctx, void *data, size_t size) {
    (void)ctx;
    if (size < sizeof(struct scx_telemetry_event)) return 0;
    const struct scx_telemetry_event *evt = (const struct scx_telemetry_event *)data;

    pthread_mutex_lock(&g_lock);
    if (evt->event_type == EVT_SCHED_LOST) {
        handle_sched_ext_detached_locked("sched_ext scheduler detached during execution");
        pthread_mutex_unlock(&g_lock);
        return 0;
    }

    for (int i = 0; i < MAX_RUNS; i++) {
        if (g_runs[i].in_use && g_runs[i].cgroup_id == evt->cgroup_id) {
            record_run_event_locked(&g_runs[i], evt);
            break;
        }
    }
    pthread_mutex_unlock(&g_lock);
    return 0;
}

static void init_cgroup_slice(void) {
    mkdir("/sys/fs/cgroup/taskmgr.slice", 0755);
    g_cgroup_v2_available = file_exists("/sys/fs/cgroup/cgroup.controllers");
    if (g_cgroup_v2_available) {
        /* Enable cpu controller if available */
        write_file_str("/sys/fs/cgroup/cgroup.subtree_control", "+cpu");
    }
}

static void init_bpf_and_readiness(void) {
    struct utsname uts;
    if (uname(&uts) == 0) {
        snprintf(g_kernel_release, sizeof(g_kernel_release), "%s", uts.release);
        snprintf(g_arch, sizeof(g_arch), "%s", uts.machine);
    }

    int maj = 0, min = 0;
    parse_kernel_version(g_kernel_release, &maj, &min);
    g_btf_available = file_exists("/sys/kernel/btf/vmlinux");

    /* Load optional Linux Default companion tracepoints */
    char tp_path[600];
    snprintf(tp_path, sizeof(tp_path), "%s/tp_taskmgr.bpf.o", g_bpf_dir);
    if (g_btf_available && file_exists(tp_path)) {
        g_tp_obj = bpf_object__open_file(tp_path, NULL);
        if (g_tp_obj && bpf_object__load(g_tp_obj) == 0) {
            struct bpf_program *prog;
            bpf_object__for_each_program(prog, g_tp_obj) {
                struct bpf_link *lnk = bpf_program__attach(prog);
                if (lnk && g_tp_link_count < 8) {
                    g_tp_links[g_tp_link_count++] = lnk;
                }
            }
            g_tp_cgroup_fd = bpf_object__find_map_fd_by_name(g_tp_obj, "default_cgroup_map");
            g_tp_pid_cgroup_fd = bpf_object__find_map_fd_by_name(g_tp_obj, "pid_cgroup_map");
            g_tp_stats_fd = bpf_object__find_map_fd_by_name(g_tp_obj, "default_stats_map");
            int rb_fd = bpf_object__find_map_fd_by_name(g_tp_obj, "default_events_rb");
            if (rb_fd >= 0) {
                g_tp_rb = ring_buffer__new(rb_fd, on_bpf_event, NULL, NULL);
            }
            g_tracepoints_available = (g_tp_link_count > 0 && g_tp_cgroup_fd >= 0);
        }
    }

    /* Verify kernel + BTF + cgroup v2 + sched_ext sysfs before loading scx_taskmgr */
    if (maj < 6 || (maj == 6 && min < 12)) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "Kernel %s does not support sched_ext (Linux 6.12+ required)", g_kernel_release);
        return;
    }
    if (!g_btf_available) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "Kernel BTF (/sys/kernel/btf/vmlinux) is missing or disabled");
        return;
    }
    if (!g_cgroup_v2_available) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "Unified cgroup v2 hierarchy is not mounted at /sys/fs/cgroup");
        return;
    }
    if (!file_exists("/sys/kernel/sched_ext")) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "CONFIG_SCHED_CLASS_EXT is not enabled in kernel %s", g_kernel_release);
        return;
    }

    char scx_path[600];
    snprintf(scx_path, sizeof(scx_path), "%s/scx_taskmgr.bpf.o", g_bpf_dir);
    if (!file_exists(scx_path)) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "Native scx_taskmgr.bpf.o not built on this host");
        return;
    }

    g_scx_obj = bpf_object__open_file(scx_path, NULL);
    if (!g_scx_obj || bpf_object__load(g_scx_obj) != 0) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "Failed to load scx_taskmgr.bpf.o into kernel BPF verifier");
        return;
    }

    struct bpf_map *ops_map = bpf_object__find_map_by_name(g_scx_obj, "taskmgr_ops");
    if (!ops_map) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "scx_taskmgr struct_ops map 'taskmgr_ops' not found");
        return;
    }

    g_scx_link = bpf_map__attach_struct_ops(ops_map);
    if (!g_scx_link) {
        snprintf(g_readiness_reason, sizeof(g_readiness_reason),
                 "Failed to attach sched_ext struct_ops (another sched_ext scheduler may be active)");
        return;
    }

    g_cgroup_policy_fd = bpf_object__find_map_fd_by_name(g_scx_obj, "cgroup_policy_map");
    g_scx_stats_fd = bpf_object__find_map_fd_by_name(g_scx_obj, "run_stats_map");
    int scx_rb_fd = bpf_object__find_map_fd_by_name(g_scx_obj, "scx_events_rb");
    if (scx_rb_fd >= 0) {
        g_scx_rb = ring_buffer__new(scx_rb_fd, on_bpf_event, NULL, NULL);
    }

    g_sched_ext_attached = true;
    g_sched_ext_available = true;
    g_readiness_reason[0] = '\0';
}

static void *monitor_thread(void *arg) {
    (void)arg;
    while (g_running) {
        if (g_scx_rb) ring_buffer__poll(g_scx_rb, 50);
        if (g_tp_rb) ring_buffer__poll(g_tp_rb, 10);

        pthread_mutex_lock(&g_lock);
        /* Check sysfs sched_ext state in case external detach occurred */
        if (g_sched_ext_attached) {
            char state_buf[64] = {0};
            if (!read_file_str("/sys/kernel/sched_ext/state", state_buf, sizeof(state_buf)) ||
                strcmp(state_buf, "enabled") != 0) {
                handle_sched_ext_detached_locked("sched_ext detached (state is no longer enabled)");
            }
        }

        /* Reap exited supervised children */
        for (int i = 0; i < MAX_RUNS; i++) {
            struct supervised_run *r = &g_runs[i];
            if (!r->in_use || !r->active || r->pid <= 0) continue;
            int status = 0;
            pid_t res = waitpid(r->pid, &status, WNOHANG);
            if (res == r->pid) {
                r->active = false;
                r->exited = true;
                if (WIFEXITED(status)) {
                    r->exit_code = WEXITSTATUS(status);
                    r->exit_signal = 0;
                } else if (WIFSIGNALED(status)) {
                    r->exit_code = -1;
                    r->exit_signal = WTERMSIG(status);
                }
                if (r->cgroup_id && r->policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                    bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
                }
                if (r->cgroup_id && r->policy_id == POLICY_LINUX_DEFAULT && g_tp_cgroup_fd >= 0) {
                    bpf_map_delete_elem(g_tp_cgroup_fd, &r->cgroup_id);
                    u32 upid = (u32)r->pid;
                    bpf_map_delete_elem(g_tp_pid_cgroup_fd, &upid);
                }
                rmdir(r->cgroup_path);
            }
        }
        pthread_mutex_unlock(&g_lock);
        usleep(50000);
    }
    return NULL;
}

static struct supervised_run *find_run_locked(const char *run_id) {
    for (int i = 0; i < MAX_RUNS; i++) {
        if (g_runs[i].in_use && strcmp(g_runs[i].run_id, run_id) == 0) {
            return &g_runs[i];
        }
    }
    return NULL;
}

static struct supervised_run *alloc_run_locked(void) {
    for (int i = 0; i < MAX_RUNS; i++) {
        if (!g_runs[i].in_use) {
            memset(&g_runs[i], 0, sizeof(g_runs[i]));
            g_runs[i].in_use = true;
            return &g_runs[i];
        }
    }
    /* Reuse oldest completed run slot */
    for (int i = 0; i < MAX_RUNS; i++) {
        if (!g_runs[i].active) {
            memset(&g_runs[i], 0, sizeof(g_runs[i]));
            g_runs[i].in_use = true;
            return &g_runs[i];
        }
    }
    return NULL;
}

static u64 read_cgroup_cpu_usage_ns(const char *cgroup_path) {
    char stat_path[300];
    snprintf(stat_path, sizeof(stat_path), "%s/cpu.stat", cgroup_path);
    FILE *fp = fopen(stat_path, "r");
    if (!fp) return 0;
    char key[64];
    unsigned long long val = 0;
    u64 usage_ns = 0;
    while (fscanf(fp, "%63s %llu", key, &val) == 2) {
        if (strcmp(key, "usage_usec") == 0) {
            usage_ns = (u64)val * 1000ULL;
            break;
        }
    }
    fclose(fp);
    return usage_ns;
}

static void handle_client_line(int client_fd, const char *req) {
    char op[64] = {0};
    char resp[32768];

    if (!json_get_string(req, "op", op, sizeof(op))) {
        snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Missing op\"}\n");
        write(client_fd, resp, strlen(resp));
        return;
    }

    if (strcmp(op, "get_readiness") == 0) {
        pthread_mutex_lock(&g_lock);
        char esc_reason[512], esc_kernel[256], esc_arch[128];
        json_escape(g_readiness_reason, esc_reason, sizeof(esc_reason));
        json_escape(g_kernel_release, esc_kernel, sizeof(esc_kernel));
        json_escape(g_arch, esc_arch, sizeof(esc_arch));
        snprintf(
            resp, sizeof(resp),
            "{\"ok\":true,\"schedExtAvailable\":%s,\"schedExtAttached\":%s,"
            "\"tracepointsAvailable\":%s,\"btfAvailable\":%s,\"cgroupV2Available\":%s,"
            "\"kernelVersion\":\"%s\",\"arch\":\"%s\",\"reason\":%s%s%s}\n",
            g_sched_ext_available ? "true" : "false",
            g_sched_ext_attached ? "true" : "false",
            g_tracepoints_available ? "true" : "false",
            g_btf_available ? "true" : "false",
            g_cgroup_v2_available ? "true" : "false",
            esc_kernel, esc_arch,
            esc_reason[0] ? "\"" : "", esc_reason[0] ? esc_reason : "null", esc_reason[0] ? "\"" : ""
        );
        pthread_mutex_unlock(&g_lock);
        write(client_fd, resp, strlen(resp));
        return;
    }

    if (strcmp(op, "create_run") == 0) {
        char run_id[96] = {0};
        char interpreter[256] = {0};
        char script_path[512] = {0};
        char output_dir[512] = {0};
        char working_dir[512] = {0};
        int policy_id = POLICY_LINUX_DEFAULT;

        if (!json_get_string(req, "runId", run_id, sizeof(run_id)) ||
            !json_get_string(req, "interpreter", interpreter, sizeof(interpreter)) ||
            !json_get_string(req, "outputDir", output_dir, sizeof(output_dir))) {
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Missing required run fields\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }
        json_get_string(req, "scriptPath", script_path, sizeof(script_path));
        if (!json_get_string(req, "workingDir", working_dir, sizeof(working_dir)) || !working_dir[0]) {
            snprintf(working_dir, sizeof(working_dir), "%s", output_dir);
        }
        json_get_int(req, "policyId", &policy_id);

        /* Parse ordered arguments array if provided: "args":["a","b"] */
        char *argv_exec[68];
        int argc_exec = 0;
        argv_exec[argc_exec++] = interpreter;
        if (script_path[0]) {
            argv_exec[argc_exec++] = script_path;
        }

        char arg_bufs[64][256];
        int arg_slot = 0;
        const char *args_ptr = strstr(req, "\"args\"");
        if (args_ptr) {
            const char *br = strchr(args_ptr, '[');
            if (br) {
                const char *p = br + 1;
                while (*p && *p != ']' && argc_exec < 66 && arg_slot < 64) {
                    while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
                    if (*p == '"') {
                        p++;
                        size_t k = 0;
                        while (*p && *p != '"' && k + 1 < 256) {
                            if (*p == '\\' && *(p + 1)) p++;
                            arg_bufs[arg_slot][k++] = *p++;
                        }
                        arg_bufs[arg_slot][k] = '\0';
                        if (*p == '"') p++;
                        argv_exec[argc_exec++] = arg_bufs[arg_slot++];
                    } else {
                        break;
                    }
                }
            }
        }
        argv_exec[argc_exec] = NULL;

        /* Parse optional env array: "env":["KEY=VAL",...] */
        char env_bufs[32][256];
        int env_count = 0;
        const char *env_ptr = strstr(req, "\"env\"");
        if (env_ptr) {
            const char *br = strchr(env_ptr, '[');
            if (br) {
                const char *p = br + 1;
                while (*p && *p != ']' && env_count < 32) {
                    while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
                    if (*p == '"') {
                        p++;
                        size_t k = 0;
                        while (*p && *p != '"' && k + 1 < 256) {
                            if (*p == '\\' && *(p + 1)) p++;
                            env_bufs[env_count][k++] = *p++;
                        }
                        env_bufs[env_count][k] = '\0';
                        if (*p == '"') p++;
                        env_count++;
                    } else {
                        break;
                    }
                }
            }
        }

        pthread_mutex_lock(&g_lock);
        if (policy_id != POLICY_LINUX_DEFAULT && (!g_sched_ext_available || !g_sched_ext_attached)) {
            char esc[512];
            json_escape(g_readiness_reason, esc, sizeof(esc));
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"%s\"}\n", esc);
            write(client_fd, resp, strlen(resp));
            return;
        }

        struct supervised_run *r = alloc_run_locked();
        if (!r) {
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Max supervised runs reached\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        snprintf(r->run_id, sizeof(r->run_id), "%s", run_id);
        snprintf(r->output_dir, sizeof(r->output_dir), "%s", output_dir);
        snprintf(r->cgroup_path, sizeof(r->cgroup_path), "%s/run-%s", CGROUP_ROOT, run_id);
        r->policy_id = (u32)policy_id;

        if (mkdir(r->cgroup_path, 0755) != 0 && errno != EEXIST) {
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Failed to create run cgroup: %s\"}\n", strerror(errno));
            write(client_fd, resp, strlen(resp));
            return;
        }

        struct stat cg_st;
        if (stat(r->cgroup_path, &cg_st) != 0 || cg_st.st_ino == 0) {
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Failed to resolve run cgroup inode\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }
        r->cgroup_id = (u64)cg_st.st_ino;

        /* Register cgroup -> policy BEFORE starting workload */
        if (policy_id != POLICY_LINUX_DEFAULT) {
            if (g_cgroup_policy_fd < 0) {
                rmdir(r->cgroup_path);
                r->in_use = false;
                pthread_mutex_unlock(&g_lock);
                snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"BPF cgroup_policy_map is unavailable\"}\n");
                write(client_fd, resp, strlen(resp));
                return;
            }
            struct cgroup_policy_cfg cfg = {
                .policy_id = (u32)policy_id,
                .active = 1,
                .run_id_hash = fnv1a_hash(run_id),
            };
            struct run_stats zero_st = { .last_est_burst_ns = SJF_INIT_BURST_NS };
            if (bpf_map_update_elem(g_cgroup_policy_fd, &r->cgroup_id, &cfg, BPF_ANY) != 0) {
                rmdir(r->cgroup_path);
                r->in_use = false;
                pthread_mutex_unlock(&g_lock);
                snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Failed to register cgroup policy in BPF map\"}\n");
                write(client_fd, resp, strlen(resp));
                return;
            }
            if (g_scx_stats_fd >= 0) {
                bpf_map_update_elem(g_scx_stats_fd, &r->cgroup_id, &zero_st, BPF_ANY);
            }
        } else if (g_tracepoints_available && g_tp_cgroup_fd >= 0) {
            u32 one = 1;
            struct run_stats zero_st = {0};
            bpf_map_update_elem(g_tp_cgroup_fd, &r->cgroup_id, &one, BPF_ANY);
            if (g_tp_stats_fd >= 0) {
                bpf_map_update_elem(g_tp_stats_fd, &r->cgroup_id, &zero_st, BPF_ANY);
            }
        }

        struct passwd *pw = getpwnam(g_runner_user);
        if (!pw) {
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            } else if (g_tracepoints_available && g_tp_cgroup_fd >= 0) {
                bpf_map_delete_elem(g_tp_cgroup_fd, &r->cgroup_id);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Unprivileged runner user not found\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        int sync_pipe[2];
        int exec_pipe[2];
        if (pipe(sync_pipe) != 0) {
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Failed to create sync pipe\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }
        if (pipe2(exec_pipe, O_CLOEXEC) != 0) {
            close(sync_pipe[0]);
            close(sync_pipe[1]);
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Failed to create exec confirmation pipe\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        pid_t child = fork();
        if (child < 0) {
            close(sync_pipe[0]);
            close(sync_pipe[1]);
            close(exec_pipe[0]);
            close(exec_pipe[1]);
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Fork failed\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        if (child == 0) {
            close(sync_pipe[1]);
            close(exec_pipe[0]);
            char go = 0;
            ssize_t rbytes = read(sync_pipe[0], &go, 1);
            close(sync_pipe[0]);
            if (rbytes <= 0 || go != '1') {
                _exit(124);
            }

            setsid();
            if (initgroups(pw->pw_name, pw->pw_gid) != 0 ||
                setgid(pw->pw_gid) != 0 ||
                setuid(pw->pw_uid) != 0) {
                struct exec_error_info err_info = { .err_no = errno, .stage = "drop_privileges" };
                write(exec_pipe[1], &err_info, sizeof(err_info));
                close(exec_pipe[1]);
                _exit(126);
            }
            if (chdir(working_dir) != 0) {
                struct exec_error_info err_info = { .err_no = errno, .stage = "chdir" };
                write(exec_pipe[1], &err_info, sizeof(err_info));
                close(exec_pipe[1]);
                _exit(125);
            }
            for (int e = 0; e < env_count; e++) {
                char *eq = strchr(env_bufs[e], '=');
                if (eq && eq != env_bufs[e]) {
                    *eq = '\0';
                    setenv(env_bufs[e], eq + 1, 1);
                }
            }
            setenv("TASK_MANAGER_OUTPUT_DIR", output_dir, 1);
            setenv("HOME", output_dir, 1);

            int devnull = open("/dev/null", O_RDONLY);
            if (devnull >= 0) {
                dup2(devnull, STDIN_FILENO);
                close(devnull);
            }
            char stdout_log[600], stderr_log[600];
            snprintf(stdout_log, sizeof(stdout_log), "%s/../supervisor-stdout.log", output_dir);
            snprintf(stderr_log, sizeof(stderr_log), "%s/../supervisor-stderr.log", output_dir);
            int fd_out = open(stdout_log, O_WRONLY | O_CREAT | O_TRUNC, 0640);
            if (fd_out < 0) {
                snprintf(stdout_log, sizeof(stdout_log), "%s/.taskmgr-stdout.log", output_dir);
                fd_out = open(stdout_log, O_WRONLY | O_CREAT | O_TRUNC, 0640);
            }
            int fd_err = open(stderr_log, O_WRONLY | O_CREAT | O_TRUNC, 0640);
            if (fd_err < 0) {
                snprintf(stderr_log, sizeof(stderr_log), "%s/.taskmgr-stderr.log", output_dir);
                fd_err = open(stderr_log, O_WRONLY | O_CREAT | O_TRUNC, 0640);
            }
            if (fd_out >= 0) { dup2(fd_out, STDOUT_FILENO); close(fd_out); }
            if (fd_err >= 0) { dup2(fd_err, STDERR_FILENO); close(fd_err); }

            execv(interpreter, argv_exec);
            struct exec_error_info err_info = { .err_no = errno, .stage = "exec" };
            write(exec_pipe[1], &err_info, sizeof(err_info));
            close(exec_pipe[1]);
            _exit(127);
        }

        /* Parent: attach child PID into run cgroup BEFORE releasing sync_pipe */
        close(sync_pipe[0]);
        close(exec_pipe[1]);

        char procs_path[300], pid_str[32];
        snprintf(procs_path, sizeof(procs_path), "%s/cgroup.procs", r->cgroup_path);
        snprintf(pid_str, sizeof(pid_str), "%d", child);
        if (!write_file_str(procs_path, pid_str)) {
            close(sync_pipe[1]);
            close(exec_pipe[0]);
            kill(child, SIGKILL);
            waitpid(child, NULL, 0);
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            } else if (g_tracepoints_available && g_tp_cgroup_fd >= 0) {
                bpf_map_delete_elem(g_tp_cgroup_fd, &r->cgroup_id);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Failed to place workload PID into run cgroup\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        if (policy_id == POLICY_LINUX_DEFAULT && g_tracepoints_available && g_tp_pid_cgroup_fd >= 0) {
            u32 upid = (u32)child;
            bpf_map_update_elem(g_tp_pid_cgroup_fd, &upid, &r->cgroup_id, BPF_ANY);
        }

        /* Set SCHED_EXT (7) only when policy != linux-default, else verify SCHED_OTHER (0) */
        if (policy_id != POLICY_LINUX_DEFAULT) {
            struct sched_param sp = { .sched_priority = 0 };
            if (sched_setscheduler(child, SCHED_EXT, &sp) != 0 || sched_getscheduler(child) != SCHED_EXT) {
                int saved_err = errno;
                close(sync_pipe[1]);
                close(exec_pipe[0]);
                kill(child, SIGKILL);
                waitpid(child, NULL, 0);
                if (g_cgroup_policy_fd >= 0) {
                    bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
                }
                rmdir(r->cgroup_path);
                r->in_use = false;
                pthread_mutex_unlock(&g_lock);
                snprintf(resp, sizeof(resp),
                         "{\"ok\":false,\"error\":\"Failed to assign SCHED_EXT policy: %s\"}\n",
                         saved_err ? strerror(saved_err) : "effective scheduler mismatch");
                write(client_fd, resp, strlen(resp));
                return;
            }
        } else if (sched_getscheduler(child) != SCHED_OTHER) {
            close(sync_pipe[1]);
            close(exec_pipe[0]);
            kill(child, SIGKILL);
            waitpid(child, NULL, 0);
            if (g_tracepoints_available && g_tp_cgroup_fd >= 0) {
                bpf_map_delete_elem(g_tp_cgroup_fd, &r->cgroup_id);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Effective policy mismatch: expected SCHED_OTHER\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        /* Release child and confirm interpreter execv() succeeds via O_CLOEXEC pipe */
        write(sync_pipe[1], "1", 1);
        close(sync_pipe[1]);

        struct exec_error_info exec_err = {0};
        ssize_t en = read(exec_pipe[0], &exec_err, sizeof(exec_err));
        close(exec_pipe[0]);

        if (en > 0) {
            waitpid(child, NULL, 0);
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            } else if (g_tracepoints_available && g_tp_cgroup_fd >= 0) {
                bpf_map_delete_elem(g_tp_cgroup_fd, &r->cgroup_id);
                u32 upid = (u32)child;
                bpf_map_delete_elem(g_tp_pid_cgroup_fd, &upid);
            }
            rmdir(r->cgroup_path);
            r->in_use = false;
            pthread_mutex_unlock(&g_lock);
            char esc_err[256];
            json_escape(strerror(exec_err.err_no), esc_err, sizeof(esc_err));
            snprintf(resp, sizeof(resp),
                     "{\"ok\":false,\"error\":\"Interpreter launch failed (%s): %s\"}\n",
                     exec_err.stage, esc_err);
            write(client_fd, resp, strlen(resp));
            return;
        }

        /* execv() succeeded; check whether a fast script already exited */
        r->pid = child;
        int wstatus = 0;
        pid_t wres = waitpid(child, &wstatus, WNOHANG);
        if (wres == child) {
            r->active = false;
            r->exited = true;
            if (WIFEXITED(wstatus)) {
                r->exit_code = WEXITSTATUS(wstatus);
                r->exit_signal = 0;
            } else if (WIFSIGNALED(wstatus)) {
                r->exit_code = -1;
                r->exit_signal = WTERMSIG(wstatus);
            }
            if (policy_id != POLICY_LINUX_DEFAULT && g_cgroup_policy_fd >= 0) {
                bpf_map_delete_elem(g_cgroup_policy_fd, &r->cgroup_id);
            } else if (g_tracepoints_available && g_tp_cgroup_fd >= 0) {
                bpf_map_delete_elem(g_tp_cgroup_fd, &r->cgroup_id);
                u32 upid = (u32)child;
                bpf_map_delete_elem(g_tp_pid_cgroup_fd, &upid);
            }
            rmdir(r->cgroup_path);
        } else {
            r->active = true;
            r->exited = false;
        }

        snprintf(resp, sizeof(resp),
                 "{\"ok\":true,\"pid\":%d,\"cgroupId\":%llu,\"cgroupPath\":\"%s\","
                 "\"exited\":%s,\"exitCode\":%d,\"exitSignal\":%d}\n",
                 child, (unsigned long long)r->cgroup_id, r->cgroup_path,
                 r->exited ? "true" : "false", r->exit_code, r->exit_signal);
        pthread_mutex_unlock(&g_lock);
        write(client_fd, resp, strlen(resp));
        return;
    }

    if (strcmp(op, "stop_run") == 0) {
        char run_id[96] = {0};
        if (!json_get_string(req, "runId", run_id, sizeof(run_id))) {
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Missing runId\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }
        pthread_mutex_lock(&g_lock);
        struct supervised_run *r = find_run_locked(run_id);
        if (!r) {
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Run not found\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }
        r->stop_requested = true;
        if (r->active) {
            kill_run_cgroup(r);
        }
        pthread_mutex_unlock(&g_lock);
        snprintf(resp, sizeof(resp), "{\"ok\":true}\n");
        write(client_fd, resp, strlen(resp));
        return;
    }

    if (strcmp(op, "get_run_state") == 0) {
        char run_id[96] = {0};
        if (!json_get_string(req, "runId", run_id, sizeof(run_id))) {
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Missing runId\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }
        pthread_mutex_lock(&g_lock);
        struct supervised_run *r = find_run_locked(run_id);
        if (!r) {
            pthread_mutex_unlock(&g_lock);
            snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Run not found\"}\n");
            write(client_fd, resp, strlen(resp));
            return;
        }

        struct run_stats st = {0};
        if (r->cgroup_id) {
            int sfd = (r->policy_id == POLICY_LINUX_DEFAULT) ? g_tp_stats_fd : g_scx_stats_fd;
            if (sfd >= 0) {
                bpf_map_lookup_elem(sfd, &r->cgroup_id, &st);
            }
        }
        if (st.cpu_time_ns == 0 && r->active) {
            st.cpu_time_ns = read_cgroup_cpu_usage_ns(r->cgroup_path);
        }

        char esc_fail[512];
        json_escape(r->failure_reason, esc_fail, sizeof(esc_fail));

        int off = snprintf(
            resp, sizeof(resp),
            "{\"ok\":true,\"active\":%s,\"exited\":%s,\"pid\":%d,\"stopRequested\":%s,"
            "\"schedulerLost\":%s,\"exitCode\":%d,\"exitSignal\":%d,\"failureReason\":\"%s\","
            "\"stats\":{\"cpuTimeNs\":%llu,\"waitTimeNs\":%llu,\"dispatches\":%llu,"
            "\"migrations\":%llu,\"wakeups\":%llu,\"droppedEvents\":%llu,\"lastEstBurstNs\":%llu,\"activeQueued\":%u},"
            "\"events\":[",
            r->active ? "true" : "false",
            r->exited ? "true" : "false",
            r->pid,
            r->stop_requested ? "true" : "false",
            r->scheduler_lost ? "true" : "false",
            r->exit_code,
            r->exit_signal,
            esc_fail,
            (unsigned long long)st.cpu_time_ns,
            (unsigned long long)st.wait_time_ns,
            (unsigned long long)st.dispatches,
            (unsigned long long)st.migrations,
            (unsigned long long)st.wakeups,
            (unsigned long long)(st.dropped_events + r->local_dropped),
            (unsigned long long)st.last_est_burst_ns,
            st.active_queued
        );

        size_t max_emit = r->event_count < 64 ? r->event_count : 64;
        size_t start_idx = r->event_count - max_emit;
        for (size_t k = 0; k < max_emit && off < (int)sizeof(resp) - 256; k++) {
            size_t idx = (r->event_head + start_idx + k) % MAX_EVENTS_PER_RUN;
            struct timeline_entry *e = &r->events[idx];
            off += snprintf(
                resp + off, sizeof(resp) - (size_t)off,
                "%s{\"tsNs\":%llu,\"pid\":%u,\"cpu\":%u,\"prevCpu\":%u,\"policyId\":%u,\"type\":%u,\"v1\":%llu,\"v2\":%llu}",
                k > 0 ? "," : "",
                (unsigned long long)e->timestamp_ns, e->pid, e->cpu, e->prev_cpu,
                e->policy_id, e->event_type,
                (unsigned long long)e->value1, (unsigned long long)e->value2
            );
        }
        snprintf(resp + off, sizeof(resp) - (size_t)off, "]}\n");
        pthread_mutex_unlock(&g_lock);
        write(client_fd, resp, strlen(resp));
        return;
    }

    if (strcmp(op, "detach_scx") == 0) {
        pthread_mutex_lock(&g_lock);
        if (g_scx_link) {
            bpf_link__destroy(g_scx_link);
            g_scx_link = NULL;
        }
        handle_sched_ext_detached_locked("sched_ext detached via operator request");
        pthread_mutex_unlock(&g_lock);
        snprintf(resp, sizeof(resp), "{\"ok\":true}\n");
        write(client_fd, resp, strlen(resp));
        return;
    }

    snprintf(resp, sizeof(resp), "{\"ok\":false,\"error\":\"Unknown op\"}\n");
    write(client_fd, resp, strlen(resp));
}

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) snprintf(g_sock_path, sizeof(g_sock_path), "%s", argv[++i]);
        else if (strcmp(argv[i], "--runner-user") == 0 && i + 1 < argc) snprintf(g_runner_user, sizeof(g_runner_user), "%s", argv[++i]);
        else if (strcmp(argv[i], "--backend-group") == 0 && i + 1 < argc) snprintf(g_backend_group, sizeof(g_backend_group), "%s", argv[++i]);
        else if (strcmp(argv[i], "--bpf-dir") == 0 && i + 1 < argc) snprintf(g_bpf_dir, sizeof(g_bpf_dir), "%s", argv[++i]);
    }

    signal(SIGINT, handle_sig);
    signal(SIGTERM, handle_sig);
    signal(SIGPIPE, SIG_IGN);

    init_cgroup_slice();
    init_bpf_and_readiness();

    mkdir("/run/task-manager", 0750);
    unlink(g_sock_path);

    int srv = socket(AF_UNIX, SOCK_STREAM, 0);
    if (srv < 0) {
        perror("socket");
        return 1;
    }

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(srv, 32) != 0) {
        perror("bind/listen");
        close(srv);
        return 1;
    }

    struct group *grp = getgrnam(g_backend_group);
    if (grp) {
        chown("/run/task-manager", 0, grp->gr_gid);
        chown(g_sock_path, 0, grp->gr_gid);
    }
    chmod(g_sock_path, 0660);

    pthread_t mon_tid;
    pthread_create(&mon_tid, NULL, monitor_thread, NULL);

    while (g_running) {
        int cfd = accept(srv, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            break;
        }

        struct ucred cred;
        socklen_t clen = sizeof(cred);
        if (getsockopt(cfd, SOL_SOCKET, SO_PEERCRED, &cred, &clen) == 0) {
            if (cred.uid != 0 && grp && cred.gid != grp->gr_gid) {
                close(cfd);
                continue;
            }
        }

        char buf[8192];
        ssize_t n = read(cfd, buf, sizeof(buf) - 1);
        if (n > 0) {
            buf[n] = '\0';
            handle_client_line(cfd, buf);
        }
        close(cfd);
    }

    pthread_join(mon_tid, NULL);
    close(srv);
    unlink(g_sock_path);
    if (g_scx_link) bpf_link__destroy(g_scx_link);
    if (g_scx_obj) bpf_object__close(g_scx_obj);
    for (int i = 0; i < g_tp_link_count; i++) {
        if (g_tp_links[i]) bpf_link__destroy(g_tp_links[i]);
    }
    if (g_tp_obj) bpf_object__close(g_tp_obj);
    return 0;
}
