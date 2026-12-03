import { useEffect, useSyncExternalStore } from 'react';
import { Modal } from 'antd';
import { versionManager } from '@/integration/version';

/** Mounted once under the shell ConfigProvider, including shell business pages. */
export default function VersionUpdateNotice() {
  const open = useSyncExternalStore(versionManager.subscribe, versionManager.getSnapshot);
  useEffect(() => {
    versionManager.start();
    return () => {
      versionManager.destroy();
    };
  }, []);

  return (
    <Modal
      open={open}
      title="系统版本更新"
      cancelText="稍后刷新"
      okText="立即刷新"
      onCancel={versionManager.dismiss}
      onOk={() => window.location.reload()}
      closable={false}
      maskClosable={false}
      keyboard={false}
      centered
    >
      检测到当前应用已发布新版本，请保存当前业务数据后刷新页面。
    </Modal>
  );
}
