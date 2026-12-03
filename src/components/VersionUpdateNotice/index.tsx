import { useEffect, useSyncExternalStore } from 'react';
import { Alert, Modal } from 'antd';
import { versionManager } from '@/integration/version';

/** Mounted once under the shell ConfigProvider, including shell business pages. */
export default function VersionUpdateNotice() {
  const notice = useSyncExternalStore(versionManager.subscribe, versionManager.getNotice);
  useEffect(() => {
    versionManager.start();
    return () => {
      versionManager.destroy();
    };
  }, []);

  return (
    <>
      {notice === 'banner' && (
        <Alert
          type="warning"
          showIcon
          role="status"
          title="新版本已发布。请先保存当前工作，再刷新浏览器页面。"
          style={{
            position: 'fixed',
            top: 0,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 99,
            width: 'max-content',
            maxWidth: 'calc(100% - 24px)',
            pointerEvents: 'none',
          }}
        />
      )}
      <Modal
        open={notice === 'modal'}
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
        检测到当前应用已发布新版本，请保存当前业务数据后刷新浏览器页面。
      </Modal>
    </>
  );
}
