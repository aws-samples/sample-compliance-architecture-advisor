"""Synthesize FORGE stacks for a chosen deployment config, for tests.

The cdk.out based suites (test_hardening, test_api_hardening_and_roles)
assert over whatever config was synthesized last. Some suites need a
particular config instead, such as data_protection.cmk on or a custom
bootstrap qualifier, so they call synth_app() or synth_installer(). Those
build the stacks from the same stack classes app.py and installer_app.py
use and return the templates as dicts.

The stacks name their Lambda assets relative to infra/ ("../backend/...",
and the installer's ".."), and backend/pace/dist is a build output. So the
synthesis runs in a child Python process whose working directory is the
infra/ folder of a throwaway tree that holds one placeholder file per asset
directory. The CDK's JavaScript runtime resolves those relative paths
against that process's working directory. The tests need no npm build, no
cdk CLI, no AWS credentials and no network, and nothing is written to the
repository.

Only the child process imports aws_cdk.
"""
import copy
import json
import multiprocessing
import os
import shutil
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
INFRA_DIR = os.path.dirname(HERE)
REPO_ROOT = os.path.dirname(INFRA_DIR)
DEPLOYMENTS_DIR = os.path.join(INFRA_DIR, "deployments")

APP_STACKS = (
    "ForgeShared",
    "ForgeKnowledgeBase",
    "ForgeArchitectAPI",
    "ForgePaceAPI",
    "ForgeFrontend",
)
INSTALLER_STACK = "ForgeInstaller"

_SYNTH_TIMEOUT_S = 900


def load_config(name):
    """Return a fresh copy of infra/deployments/<name>.yaml as a dict."""
    import yaml

    with open(os.path.join(DEPLOYMENTS_DIR, "%s.yaml" % name)) as fh:
        return copy.deepcopy(yaml.safe_load(fh))


def synth_app(*configs):
    """Synthesize the five app stacks once per config.

    Returns one {stack_name: template} dict per config, in order.
    """
    jobs = [{"kind": "app", "config": c} for c in configs]
    return [
        {name: out[name] for name in APP_STACKS}
        for out in _run(jobs)
    ]


def synth_installer(*contexts):
    """Synthesize the ForgeInstaller stack once per CDK context dict.

    Returns one template dict per context, in order.
    """
    jobs = [{"kind": "installer", "context": c or {}} for c in contexts]
    return [out[INSTALLER_STACK] for out in _run(jobs)]


def _run(jobs):
    root = tempfile.mkdtemp(prefix="forge-synth-")
    try:
        # <root>/tree mirrors the repository layout; the output folders sit
        # beside it so the installer's ".." source asset never includes them.
        infra = os.path.join(root, "tree", "infra")
        os.makedirs(infra)
        for i, job in enumerate(jobs):
            job["outdir"] = os.path.join(root, "out%d" % i)
        spec = os.path.join(root, "jobs.json")
        with open(spec, "w") as fh:
            json.dump(jobs, fh)

        env = dict(os.environ)
        # Keep a context or account from an outer `cdk` run out of the child.
        for var in ("CDK_CONTEXT_JSON", "CDK_OUTDIR", "CDK_DEFAULT_ACCOUNT"):
            env.pop(var, None)
        error_path = os.path.join(root, "child-error.txt")
        ctx = multiprocessing.get_context("spawn")
        proc = ctx.Process(
            target=_child_entry,
            args=(spec, infra, env, error_path),
        )
        proc.start()
        proc.join(_SYNTH_TIMEOUT_S)
        if proc.is_alive():
            proc.terminate()
            proc.join()
            raise RuntimeError("synth child process timed out")
        if proc.exitcode != 0:
            detail = ""
            if os.path.exists(error_path):
                with open(error_path) as fh:
                    detail = fh.read()[-4000:]
            raise RuntimeError(
                "synth child process failed (exit %d):\n%s"
                % (proc.exitcode, detail)
            )

        suffix = ".template.json"
        results = []
        for job in jobs:
            templates = {}
            for name in os.listdir(job["outdir"]):
                if name.endswith(suffix):
                    with open(os.path.join(job["outdir"], name)) as fh:
                        templates[name[: -len(suffix)]] = json.load(fh)
            results.append(templates)
        return results
    finally:
        shutil.rmtree(root, ignore_errors=True)


def _write_placeholder_assets(root, pace_functions):
    """One placeholder file in every Lambda asset directory under root."""
    for entry in pace_functions:
        dist_dir = entry[2]
        _touch(os.path.join(
            root, "backend", "pace", "dist", dist_dir, "handler.js",
        ))
    architect = os.path.join(REPO_ROOT, "backend", "architect")
    for name in sorted(os.listdir(architect)):
        if os.path.isdir(os.path.join(architect, name)):
            _touch(os.path.join(
                root, "backend", "architect", name, "index.py",
            ))


def _touch(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        fh.write("# placeholder for synthesis tests\n")


# --- child process -------------------------------------------------------


def _child_entry(spec_path, cwd, env, error_path):
    """Run one isolated CDK synthesis worker without executing a command."""
    os.chdir(cwd)
    os.environ.clear()
    os.environ.update(env)
    try:
        _child_main(spec_path)
    except BaseException:
        with open(error_path, "w") as fh:
            traceback.print_exc(file=fh)
        raise


def _child_main(spec_path):
    sys.path.insert(0, INFRA_DIR)
    import aws_cdk as cdk

    from stacks.api import ArchitectApiStack
    from stacks.constructs.pace_compute import PACE_FUNCTIONS
    from stacks.frontend import FrontendStack
    from stacks.installer import InstallerStack
    from stacks.knowledge_base import KnowledgeBaseStack
    from stacks.pace_api import PaceApiStack
    from stacks.shared import SharedStack

    # The working directory is <tree>/infra, set by _run().
    _write_placeholder_assets(os.path.dirname(os.getcwd()), PACE_FUNCTIONS)

    with open(spec_path) as fh:
        jobs = json.load(fh)

    for job in jobs:
        if job["kind"] == "app":
            config = job["config"]
            app = cdk.App(outdir=job["outdir"])
            # Same wiring as app.py, without the account lookup.
            env = cdk.Environment(region=config["region"])
            shared = SharedStack(app, "ForgeShared", env=env, config=config)
            kb = KnowledgeBaseStack(
                app, "ForgeKnowledgeBase",
                env=env, shared_stack=shared, config=config,
            )
            architect = ArchitectApiStack(
                app, "ForgeArchitectAPI",
                env=env, kb_stack=kb, shared_stack=shared, config=config,
            )
            pace = PaceApiStack(
                app, "ForgePaceAPI",
                env=env, shared_stack=shared, config=config,
            )
            FrontendStack(
                app, "ForgeFrontend",
                env=env,
                api_url=architect.api_url,
                pace_api_url=pace.api_url,
                config=config,
            )
        elif job["kind"] == "installer":
            app = cdk.App(outdir=job["outdir"], context=job["context"])
            InstallerStack(
                app, INSTALLER_STACK,
                env=cdk.Environment(region="us-east-1"),
            )
        else:
            raise ValueError("unknown job kind %r" % job["kind"])
        app.synth()
